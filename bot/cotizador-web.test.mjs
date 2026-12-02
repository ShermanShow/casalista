import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { cotizar } from './casa-lista.mjs';

const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const navegador = process.env.CASA_LISTA_BROWSER_BIN || (process.platform === 'win32' && existsSync(edge) ? edge : '');
const sinReparaciones = { estado: 'buen_estado' };
const fmt = (numero) => `$${numero.toLocaleString('es-AR')}`;
const rango = ([min, max]) => min === max ? fmt(min) : `${fmt(min)} – ${fmt(max)}`;

const interacciones = `
const leer = (id) => document.getElementById(id).textContent.trim();
const click = (selector) => document.querySelector(selector).click();
const cambiar = (id, value, tipo = 'input') => {
  const campo = document.getElementById(id);
  campo.value = value;
  campo.dispatchEvent(new Event(tipo, { bubbles: true }));
};
const salida = { errores: [] };
window.addEventListener('error', (e) => { if (e.message) salida.errores.push(e.message); });
document.addEventListener('DOMContentLoaded', () => {
  try {
    salida.vacio = leer('precio');
    click('#medidas [data-pre="2"]');
    cambiar('rl0', '4,2');
    cambiar('ra0', '3,5');
    cambiar('rh0', '2,6');
    cambiar('rp0', '2');
    cambiar('rv0', '1');
    click('#medidas #cielo');
    salida.interior = { mano: leer('precio'), materiales: leer('matSum') };
    click('#matChoice [data-v="true"]');
    click('#gamas [data-v="premium"]');
    salida.premium = { total: leer('precio'), materiales: leer('matSum'), productos: document.querySelectorAll('#prods tr .pq').length };
    click('#trabajos [data-v="frente"]');
    click('#modos [data-v="m2"]');
    cambiar('m2', '48');
    cambiar('fp', '3', 'change');
    click('#matChoice [data-v="false"]');
    salida.silleta = { mano: leer('precio'), detallaSilleta: leer('detalle').includes('silleta') };
    click('#trabajos [data-v="rejas"]');
    cambiar('m2', '15');
    salida.rejas = { mano: leer('precio'), detallaRejas: leer('detalle').includes('Rejas y aberturas') };
    click('#modos [data-v="foto"]');
    salida.foto = { mano: leer('precio'), sugiereFoto: leer('medidas').includes('Subí fotos') };
  } catch (error) { salida.errores.push(error.message); }
  document.body.dataset.pruebasCasaLista = encodeURIComponent(JSON.stringify(salida));
});`;

test('formulario real calcula interior, cambios de gama, silleta, rejas y modo foto vacío', {
  skip: navegador ? false : 'Definí CASA_LISTA_BROWSER_BIN con la ruta a un navegador Chromium.',
  timeout: 35_000,
}, async (t) => {
  const tmp = await realpath(tmpdir());
  const perfil = await mkdtemp(join(tmp, 'casa-lista-web-'));
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const core = await readFile(new URL('../cotizador.js', import.meta.url));
  const rutas = {
    '/': ['text/html; charset=utf-8', html.replace('</head>', '<script defer src="/pruebas.js"></script></head>')],
    '/pruebas.js': ['text/javascript; charset=utf-8', interacciones],
    '/cotizador.js': ['text/javascript; charset=utf-8', core],
  };
  const server = createServer((req, res) => {
    const ruta = Object.hasOwn(rutas, req.url) && rutas[req.url];
    if (ruta) res.writeHead(200, { 'Content-Type': ruta[0] }).end(ruta[1]);
    else res.writeHead(404).end();
  });
  t.after(async () => {
    await new Promise((done) => server.close(done));
    if (dirname(await realpath(perfil)) === tmp) await rm(perfil, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { stdout } = await promisify(execFile)(navegador, [
    '--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', `--user-data-dir=${perfil}`,
    '--window-size=390,844', '--dump-dom', `http://127.0.0.1:${server.address().port}/`,
  ], { windowsHide: true, timeout: 25_000, maxBuffer: 4_000_000 });
  const result = stdout.match(/data-pruebas-casa-lista="([^"]+)"/)?.[1];
  assert.ok(result, 'El formulario no completó las interacciones');
  const datos = { ...sinReparaciones, trabajo: 'interior', ambiente: { largo: 4.2, ancho: 3.5, alto: 2.6, puertas: 2, ventanas: 1, cielorraso: false } };
  const interior = cotizar(datos);
  const premium = cotizar({ ...datos, gama: 'premium' });
  const silleta = cotizar({ ...sinReparaciones, trabajo: 'frente', m2: 48, pisos: 3 });
  const rejas = cotizar({ ...sinReparaciones, trabajo: 'rejas', m2: 15 });
  assert.deepEqual(JSON.parse(decodeURIComponent(result)), {
    errores: [], vacio: 'Cargá las medidas',
    interior: { mano: rango(interior.mano_de_obra), materiales: fmt(interior.materiales) },
    premium: { total: rango(premium.total), materiales: fmt(premium.materiales), productos: premium.productos.length },
    silleta: { mano: rango(silleta.mano_de_obra), detallaSilleta: true },
    rejas: { mano: rango(rejas.mano_de_obra), detallaRejas: true },
    foto: { mano: 'Cargá las medidas', sugiereFoto: true },
  });
});
