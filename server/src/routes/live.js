import { Router } from 'express';
import { wrap } from '../lib/http.js';
import { openStream } from '../lib/live-stream.js';

/**
 * GET /api/live/stream: the live connection of an open page. What it is and who
 * is told what is in lib/live-stream.js.
 */
export const router = Router();

/**
 * Ahead of the session check. A connection is opened by the page and not by a
 * person, and is opened again whenever it breaks, so that a page left open all
 * night would otherwise stay signed in all night.
 */
export const nobodyIsThere = (req, _res, next) => {
  req.headers['x-background'] = '1';
  next();
};

router.get(
  '/stream',
  wrap(async (req, res) => {
    // Express answers HEAD with the same handler, and that has no body to wait for.
    if (req.method === 'HEAD') return res.end();
    openStream(req, res);
  }),
);
