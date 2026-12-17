import buildBravadoHandler from 'bravado-core';
import { EventEmitter } from 'events';
import _debug from 'debug';
const debug = _debug('bravado:server:route');
import omnibelt from 'omnibelt';
const { clone } = omnibelt;

export default function(api, resourceName, actionName, controller, baseContext, errorTransform) {
  const resource = api.resources[resourceName];
  const action = resource.actions[actionName];
  const handler = buildBravadoHandler(api, resourceName, actionName, controller);
  return function(req, res, next) {
    const event = {
      httpRequest: true,
      path: action['x-bravado-fullPath'],
      method: req.method.toUpperCase(),
      ip: req.connection.remoteAddress,
      requestId: req.id(),
      request: {
        path: req.params,
        querystring: req.query,
        headers: req.headers,
        body: req.body,
        files: req.files,
        bodyStream: req.body === undefined ? req : undefined
      }
    };
    let context;
    const _done = function(err, response) {
      debug('resource response', response);
      if (err) {
        debug('resource error', err);
        res.caughtError = err;
        if (!res.headersSent) {
          const { code, body } = errorTransform(err);
          res.json(code, body);
          return next();
        }
        return;
      } else if (response instanceof EventEmitter) {
        response.on('event', function(sseEvent) {
          let e = '';
          if (typeof sseEvent.event !== 'undefined') {
            e += `event: ${sseEvent.event}\n`;
          }
          if (typeof sseEvent.data !== 'undefined') {
            e += `data: ${JSON.stringify(sseEvent.data)}\n`;
          }
          if (typeof sseEvent.id !== 'undefined') {
            e += `id: ${sseEvent.id}\n`;
          }
          if (typeof sseEvent.retry !== 'undefined') {
            e += `retry: ${sseEvent.retry}\n`;
          }
          res.write(`${e}\n`);
        });
        response.on('comment', function(comment) {
          res.write(`:${comment}\n\n`);
        });
        response.on('ping', function() {
          res.write(':\n\n');
        });
        response.on('close', function() {
          res.end();
          response.removeAllListeners();
        });
        response.on('error', function() {
          res.end();
          response.removeAllListeners();
        });
        if (req.connection?.destroyed || res.destroyed) {
          response.removeAllListeners();
          return next();
        }
        res.header('Content-Type', 'text/event-stream');
        if (res.handledGzip) {
          res.handledGzip();
          res.setHeader('Content-Encoding', null);
        }
        res.flushHeaders();
        req.connection.on('close', function() {
          response.removeAllListeners();
        });
        return next();
      } else {
        res.json(context.statusCode, response);
        return next();
      }
    };
    context = Object.assign({}, {
      statusCode: 200,
      succeed: function(response) {
        _done(null, response);
      },
      fail: function(err) {
        _done(err);
      },
      done: function(err, response) {
        _done(err, response);
      }
    }, baseContext);

    try {
      res._bravado = {
        context,
        event: {
          ...event,
          request: {
            path: event.request.path,
            querystring: event.request.querystring,
            headers: event.request.headers,
            body: clone(event.request.body), // actions may modify this
            files: event.request.files
            // intentionally no bodyStream
          }
        },
        resourceName,
        actionName
      };

      handler(event, context).catch((e) => {
        if (!context.committed) {
          try { context.fail(e); } catch {}
        }
      });
    } catch (e) {
      // restify calls route handlers from a bare process.nextTick: with handleUncaughtExceptions off,
      // a synchronous throw here (e.g. clone() overflowing the stack on a deeply nested body) would
      // be uncaught and crash the process, so report it as a failed request instead.
      if (!context.committed) {
        try { context.fail(e); } catch {}
      }
    }
  };
}
