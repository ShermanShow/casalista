import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { cotizar } from './casa-lista.mjs';
import { abrirDatos, app } from './server.mjs';

const n8n = process.env.CASA_LISTA_N8N_BIN;
const localhost = '127.0.0.1';
const secreto = 'secreto-sintetico-ycloud';
const token = 'token-sintetico-voz';
const numero = '+15550100100';
const negocio = { WHATSAPP_NUMBER: numero, YCLOUD_WEBHOOK_SECRET: secreto, ELEVENLABS_TOOL_TOKEN: token };

async function escuchar(server) {
  server.listen(0, localhost);
  await once(server, 'listening');
  return server.address().port;
}

async function cerrar(server) {
  if (server.listening) await new Promise((resolve) => server.close(resolve));
}

async function habilitarExports(dir, env, botPort) {
  const archivos = ['whatsapp', 'cotizar-llamada'];
  const workflows = await Promise.all(archivos.map(async (archivo, index) => {
    const workflow = JSON.parse(await readFile(new URL(`./n8n/${archivo}.json`, import.meta.url), 'utf8'));
    workflow.id = `CasaListaTestFL${index}`;
    const backend = workflow.nodes.find((node) => node.type === 'n8n-nodes-base.httpRequest');
    const destino = new URL(backend.parameters.url);
    destino.hostname = localhost;
    destino.port = botPort;
    backend.parameters.url = destino.href;
    return workflow;
  }));
  const exportTemporal = join(dir, 'exports.json');
  await writeFile(exportTemporal, JSON.stringify(workflows));
  // En un arranque en frío, n8n carga los nodos y migra una base vacía antes de importar.
  const cli = (...args) => promisify(execFile)(process.execPath, [n8n, ...args], { env, cwd: dir, timeout: 300_000 });
  const logs = [(await cli('import:workflow', `--input=${exportTemporal}`)).stdout];
  for (const { id } of workflows) {
    const salida = await cli('publish:workflow', `--id=${id}`);
    logs.push(salida.stdout, salida.stderr);
  }
  const db = new DatabaseSync(join(dir, '.n8n', 'database.sqlite'), { readOnly: true });
  try {
    const fila = db.prepare('SELECT activeVersionId FROM workflow_entity WHERE id = ?');
    for (const { id } of workflows) assert.ok(fila.get(id)?.activeVersionId, logs.join('\n').slice(-6000));
  } finally { db.close(); }
}

async function esperarN8n(origin, process, log) {
  const vence = Date.now() + 240_000;
  let estados = [];
  while (Date.now() < vence && process.exitCode === null && process.signalCode === null) {
    try {
      const salud = await fetch(`${origin}/healthz/readiness`, { signal: AbortSignal.timeout(1000) });
      await salud.body?.cancel();
      if (!salud.ok) { await delay(250); continue; }
      estados = await Promise.all(['casa-lista-whatsapp', 'casa-lista-cotizar-llamada'].map(async (path) => {
        const response = await fetch(`${origin}/webhook/${path}`, {
          method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000),
        });
        await response.body?.cancel();
        return response.status;
      }));
      if (estados.every((status) => status !== 404)) return;
    } catch {}
    await delay(250);
  }
  assert.fail(`n8n de pruebas no registró ambos webhooks. Últimos estados: ${estados.join(', ')}. ${log().slice(-3500)}`);
}

test('exports importados en n8n atraviesan HTTP con firma, token y respuesta de caída', {
  skip: n8n ? false : 'Definí CASA_LISTA_N8N_BIN con la ruta de node_modules/n8n/bin/n8n.',
  timeout: 1_170_000,
}, async (t) => {
  const raizTemporal = await realpath(tmpdir());
  const dir = await mkdtemp(join(raizTemporal, 'casa-lista-flujos-'));
  const db = abrirDatos(':memory:');
  const salidas = [];
  const config = { ...negocio, OPENAI_API_KEY: 'mock' };
  const bot = app(config, {
    db,
    api: {
      async chat(_, entrada) {
        if (entrada.includes('1080x1920')) return { accion: 'imagen', imagen: { ancho_px: 1080, alto_px: 1920, descripcion: 'Frente gris' } };
        return { accion: 'texto', respuesta: `Casa Lista recibió ${entrada}` };
      },
      async descargarMedia() { return { bytes: Buffer.from('entrada de audio simulada'), mime: 'audio/ogg' }; },
      async transcribir() { return 'consulta por audio'; },
      async voz() { return Buffer.from('respuesta de audio simulada'); },
      async imagen() { return Buffer.from('imagen simulada'); },
      async enviar(destino, tipo, contenido) { salidas.push({ destino, tipo, contenido }); },
    },
  });
  const puertoBot = await escuchar(bot.server);
  config.PUBLIC_BASE_URL = `http://${localhost}:${puertoBot}`;
  const socket = createServer();
  const broker = createServer();
  const puertoN8n = await escuchar(socket);
  const puertoBroker = await escuchar(broker);
  await Promise.all([cerrar(socket), cerrar(broker)]);
  const hostname = `http://${localhost}:${puertoN8n}`;
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir(),
    NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || join(dir, 'node-cache'),
    N8N_USER_FOLDER: dir, DB_TYPE: 'sqlite', N8N_PORT: String(puertoN8n), N8N_HOST: localhost,
    N8N_LISTEN_ADDRESS: localhost, N8N_WEBHOOK_URL: hostname, N8N_RUNNERS_BROKER_PORT: String(puertoBroker),
    N8N_WORKFLOW_PUBLICATION_OUTBOX_POLL_INTERVAL_MS: '1000',
    N8N_SSRF_PROTECTION_ENABLED: 'true', N8N_SSRF_ALLOWED_IP_RANGES: `${localhost}/32`,
    N8N_DIAGNOSTICS_ENABLED: 'false', N8N_VERSION_NOTIFICATIONS_ENABLED: 'false', N8N_TEMPLATES_ENABLED: 'false',
    N8N_COMMUNITY_PACKAGES_ENABLED: 'false', N8N_DISABLE_UI: 'true',
    N8N_RUNNERS_MODE: 'external', N8N_RUNNERS_AUTH_TOKEN: 'runner-sintetico-casa-lista',
  };
  let servicio;
  let salidaN8n = '';
  t.after(async () => {
    if (servicio && servicio.exitCode === null && servicio.signalCode === null) {
      const cerrado = once(servicio, 'exit');
      servicio.kill();
      await cerrado;
    }
    await cerrar(bot.server);
    db.close();
    if (dirname(await realpath(dir)) === raizTemporal) await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 400 });
  });

  await habilitarExports(dir, env, puertoBot);
  servicio = spawn(process.execPath, [n8n, 'start'], { env, cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [servicio.stdout, servicio.stderr]) {
    stream.on('data', (chunk) => { salidaN8n = (salidaN8n + chunk.toString()).slice(-12_000); });
  }
  await esperarN8n(hostname, servicio, () => salidaN8n);

  const whatsapp = `${hostname}/webhook/casa-lista-whatsapp`;
  const voz = `${hostname}/webhook/casa-lista-cotizar-llamada`;
  const cliente = '+15550100200';
  const evento = {
    id: 'evento-local', type: 'whatsapp.inbound_message.received', createTime: new Date().toISOString(),
    whatsappInboundMessage: { id: 'mensaje-local', type: 'text', from: cliente, to: numero, text: { body: 'Pintura exterior 🧱' } },
  };
  const body = JSON.stringify(evento, null, 4).replace(/\n/g, '\r\n') + '\r\n';
  const ts = Math.floor(Date.now() / 1000);
  const enviar = (url, raw, headers) => fetch(url, {
    method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', ...headers }, signal: AbortSignal.timeout(15_000),
  });
  const recibido = (raw, original = raw) => {
    const signature = createHmac('sha256', secreto).update(`${ts}.${original}`).digest('hex');
    return enviar(whatsapp, raw, { 'YCloud-Signature': `t=${ts},s=${signature}` });
  };
  const datos = { trabajo: 'frente', m2: 48, pisos: 3, estado: 'buen_estado' };
  const cotizacion = (bearer, payload = datos) => enviar(voz, JSON.stringify(payload), { Authorization: `Bearer ${bearer}` });
  async function verificar(response, status) {
    const contenido = await response.text();
    assert.equal(response.status, status, `${contenido}\n${salidaN8n.slice(-3500)}`);
    return JSON.parse(contenido);
  }

  await t.test('n8n preserva espacios, CRLF y Unicode firmados, y un reintento genera una sola respuesta', async () => {
    assert.deepEqual(await verificar(await recibido(body.replace('exterior', 'interior'), body), 401), { error: 'firma_invalida' });
    assert.deepEqual(await verificar(await recibido(body), 200), { ok: true });
    assert.deepEqual(await verificar(await recibido(body), 200), { ok: true });
    await bot.drenar({ sinEspera: true });
    assert.deepEqual(salidas, [{ destino: { to: cliente }, tipo: 'text', contenido: { texto: 'Casa Lista recibió Pintura exterior 🧱' } }]);
  });

  await t.test('audio e imagen atraviesan n8n y el original queda disponible para descargar', async () => {
    const eventoCon = (id, entrada) => JSON.stringify({
      ...evento, id, whatsappInboundMessage: { ...evento.whatsappInboundMessage, id, ...entrada },
    });
    assert.deepEqual(await verificar(await recibido(eventoCon('audio', { type: 'audio', audio: { link: 'mock' } })), 200), { ok: true });
    await bot.drenar({ sinEspera: true });
    assert.equal(salidas.at(-1).tipo, 'audio');
    assert.equal(salidas.at(-1).contenido.bytes.toString(), 'respuesta de audio simulada');
    assert.deepEqual(await verificar(await recibido(eventoCon('imagen', { text: { body: 'Mostrame el frente en gris 1080x1920' } })), 200), { ok: true });
    await bot.drenar({ sinEspera: true });
    assert.equal(salidas.at(-1).tipo, 'image');
    const original = await fetch(salidas.at(-1).contenido.caption.match(/http\S+$/)[0]);
    assert.equal(original.headers.get('content-type'), 'image/jpeg');
    assert.equal(await original.text(), 'imagen simulada');
  });

  await t.test('n8n preserva el token de voz y el estimado calculado, e informa datos faltantes', async () => {
    assert.deepEqual(await verificar(await cotizacion('token-incorrecto'), 401), { error: 'credencial_invalida' });
    const estimado = await verificar(await cotizacion(token), 200);
    assert.deepEqual(estimado.total, cotizar(datos).total);
    assert.match(estimado.respuesta, /Casa Lista/);
    assert.match((await verificar(await cotizacion(token, {}), 200)).error, /interior/);
  });

  await t.test('ambos workflows devuelven un 503 explícito cuando cae el servicio', async () => {
    await cerrar(bot.server);
    assert.deepEqual(await verificar(await recibido(body), 503), { error: 'bot_no_disponible' });
    assert.deepEqual(await verificar(await cotizacion(token), 503), { error: 'cotizador_no_disponible' });
  });
});
