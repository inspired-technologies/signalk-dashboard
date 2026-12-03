const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const pluginFactory = require('../index');
const { createApp, waitFor } = require('./helpers/stubs');

// influx stand-in: health passes while `healthy`, writes are recorded
async function influxServer() {
  const state = { healthy: false, health: 0, lines: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.url.startsWith('/health')) {
        state.health += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ name: 'influxdb', status: state.healthy ? 'pass' : 'fail', message: state.healthy ? 'ready' : 'starting', checks: [] }));
        return;
      }
      state.lines.push(...body.split('\n').filter((l) => l !== ''));
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.close = () => new Promise((resolve) => server.close(resolve));
  return state;
}

describe('influx availability', () => {
  let server;
  let plugin;
  let dataDir;

  async function start() {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-dashboard-'));
    fs.writeFileSync(path.join(dataDir, 'pathconfig.json'), '[]');
    server = await influxServer();
    const app = createApp({ dataDir, selfPaths: { mmsi: '211234567' } });
    plugin = pluginFactory(app);
    plugin.start({
      hosts: { signalk: 'sk-host' },
      upload: { pathConfig: 'pathconfig.json', frequency: 1 },
      influx: { uri: server.url, token: 't', org: 'o', signalk: 'signalk_metrics', retention: 24 },
      grafana: { autostart: false },
    }, () => {});
    return app;
  }
  const cachedFiles = () => fs.readdirSync(dataDir).filter((f) => f.endsWith('.cached.json'));

  afterEach(async () => {
    if (plugin) plugin.stop();
    plugin = null;
    if (server) await server.close();
    server = null;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('subscribes and caches while influx is not available, replays once it is back', async () => {
    const app = await start();
    await waitFor(() => app.errors.length > 0, 'the influx error');
    assert.match(app.errors[0], /^Failed to connect to Influx \(.+\)$/);
    await waitFor(() => /^Caching data, next check in \d+s$/.test(app.statuses.at(-1) || ''), 'the caching state');
    // descriptions of the start are cached, the subscription is in place
    await waitFor(() => cachedFiles().length > 0 && app.onDelta !== null, 'cached descriptions and the subscription');
    assert.deepEqual(server.lines, []);
    app.onDelta({ updates: [{ $source: 'test', timestamp: new Date().toISOString(), values: [{ path: 'navigation.speedOverGround', value: 3.2 }] }] });

    server.healthy = true;
    await waitFor(() => cachedFiles().length === 0, 'the cache to be replayed');
    assert.ok(server.lines.some((l) => l.startsWith('description,') && l.includes('label=bucket')));
    await waitFor(() => server.lines.some((l) => l.includes('3.2')), 'the delta to be written');
    await waitFor(() => /^Started/.test(app.statuses.at(-1) || ''), 'the started state');
    // the error of the outage is cleared on the server (empty status) when influx is back
    assert.ok(app.statuses.includes(''));
  });

  it('stops checking influx when stopped', async () => {
    const app = await start();
    await waitFor(() => app.errors.length > 0, 'the influx error');
    plugin.stop();
    plugin = null;
    const checks = server.health;
    server.healthy = true;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(server.health, checks);
    assert.equal(app.statuses.some((s) => /^Started/.test(s)), false);
  });
});
