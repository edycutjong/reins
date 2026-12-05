// A local HTTP server that replays a captured Phoenix fixture set (for spawning the real CLI against it).
import { createServer } from "node:http";
import { fixtureFetch } from "./fixtures.mjs";

export const fixtureServer = async (label, opts) => {
  const f = fixtureFetch(label, opts);
  const srv = createServer(async (req, res) => {
    const r = await f(`http://x${req.url}`, { method: req.method });
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(await r.text());
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((ok) => srv.close(ok)) };
};
