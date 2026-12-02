import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { test } from 'node:test';
import cotizador from '../cotizador.js';
import { cotizar } from './casa-lista.mjs';
import { burbujas } from './nexbot.mjs';
import { dimensionarImagen, ejecutar, proveedores } from './proveedores.mjs';
import { abrirDatos, app } from './server.mjs';

const numero = '+15550100100';
const cliente = '+15550100200';
const config = { WHATSAPP_NUMBER: numero, YCLOUD_WEBHOOK_SECRET: 'firma-de-prueba', ELEVENLABS_TOOL_TOKEN: 'voz-de-prueba', OPENAI_API_KEY: 'mock' };
const datos = { trabajo: 'interior', estado: 'buen_estado', ambiente: { largo: 4, ancho: 3, alto: 2.5, puertas: 1, ventanas: 1, cielorraso: true } };

async function probarBot(t, handlerChat, extras = {}) {
  let reloj = Date.now();
  const salidas = [];
  const consultas = [];
  const db = abrirDatos(':memory:');
  const env = { ...config };
  const { server, drenar } = app(env, {
    db, now: () => reloj, informar: () => {},
    api: {
      chat: async (hist, mensaje) => {
        consultas.push({ hist, mensaje });
        return handlerChat(hist, mensaje);
      },
      enviar: async (destino, tipo, contenido, id) => { salidas.push({ destino, tipo, contenido, id }); },
      ...extras,
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((done) => server.close(done));
    db.close();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  env.PUBLIC_BASE_URL = origin;
  const entrada = (id, payload) => ({
    id: `evt-${id}`, type: 'whatsapp.inbound_message.received', createTime: new Date(reloj).toISOString(),
    whatsappInboundMessage: { id, from: cliente, to: numero, ...payload },
  });
  const post = (evento, valido = true, age = 0) => {
    const body = JSON.stringify(evento, null, 2);
    const ts = reloj - age;
    const sig = createHmac('sha256', valido ? config.YCLOUD_WEBHOOK_SECRET : 'otra-firma').update(`${ts}.${body}`).digest('hex');
    return fetch(`${origin}/whatsapp/ycloud`, { method: 'POST', body, headers: { 'YCloud-Signature': `t=${ts},s=${sig}` } });
  };
  const texto = (id, body, override = {}) => post(entrada(id, { type: 'text', text: { body }, ...override }));
  return { origin, drenar, entrada, texto, post, salidas, consultas, db, avanzar: (ms) => { reloj += ms; } };
}

test('usa el mismo cotizador web para paredes, cielorraso y materiales', () => {
  const s = cotizador.INIT();
  s.rooms = [{ l: 4, a: 3, h: 2.5, p: 1, v: 1 }];
  const web = cotizador.quote(s);
  const chat = cotizar(datos);
  assert.deepEqual(chat.superficies_m2, { paredes: 31.7, cielo: 12 });
  assert.deepEqual(chat.mano_de_obra, [web.lo, web.hi]);
  assert.equal(chat.materiales, cotizador.calcularMateriales(s, web).sum);
  assert.ok(cotizar({ trabajo: 'frente', estado: 'buen_estado', m2: 12 }).error);
  assert.ok(cotizar({ ...datos, ambiente: { ...datos.ambiente, puertas: undefined } }).error);
  assert.ok(cotizar({ ...datos, estado: 'requiere_preparacion' }).error);
  const frente = cotizar({ trabajo: 'frente', estado: 'buen_estado', pisos: 3, m2: 10 });
  assert.deepEqual(frente.mano_de_obra, [850000, 850000]);
});

test('las burbujas quedan en orden, conservan caracteres y cumplen el límite', () => {
  const texto = `${'x'.repeat(899)}🙂${'y'.repeat(940)}`;
  const partes = burbujas(texto);
  assert.ok(partes.every((p) => p.length <= 900 && !/[\uD800-\uDBFF]$/.test(p)));
  assert.equal(partes.join(''), texto);
});

test('firma sobre cuerpo original, ventana de firma, número propio, deduplicación y ráfagas', async (t) => {
  const bot = await probarBot(t, () => ({ accion: 'texto', respuesta: 'Hola, soy Casa Lista.' }));
  const evento = bot.entrada('uno', { type: 'text', text: { body: 'Hola' } });
  assert.equal((await bot.post(evento, false)).status, 401);
  assert.equal((await bot.post(evento, true, 301_000)).status, 401);
  assert.equal((await bot.post(evento)).status, 200);
  await bot.post(evento);
  await bot.texto('dos', 'Pintura interior');
  await bot.texto('otro-negocio', 'No corresponde', { to: '+15550100300' });
  await bot.texto('grupo', 'No corresponde', { groupId: 'test@g.us' });
  await bot.drenar();
  assert.equal(bot.salidas.length, 0);
  bot.avanzar(8_001);
  await bot.drenar();
  assert.equal(bot.consultas.length, 1);
  assert.equal(bot.consultas[0].mensaje, 'Hola\nPintura interior');
  assert.equal(bot.salidas.length, 1);
  await bot.texto('tres', '¿Atienden en CABA?');
  await bot.drenar({ sinEspera: true });
  assert.equal(bot.consultas[1].hist.length, 2);
});

test('pausa si el equipo responde y agrupa el aviso de fallo por hora', async (t) => {
  const bot = await probarBot(t, () => { throw new Error('simulado'); });
  await bot.post({ type: 'whatsapp.smb.message.echoes', whatsappMessage: { from: numero, to: cliente } });
  await bot.texto('m1', 'Hola');
  await bot.drenar({ sinEspera: true });
  assert.equal(bot.consultas.length, 0);
  bot.avanzar(300_001);
  await bot.texto('m2', 'Consulta');
  await bot.drenar({ sinEspera: true });
  await bot.texto('m3', 'Consulta de nuevo');
  await bot.drenar({ sinEspera: true });
  assert.equal(bot.consultas.length, 2);
  assert.equal(bot.salidas.length, 1);
  assert.match(bot.salidas[0].contenido.texto, /inconveniente técnico/);
});

test('derivación al equipo detiene respuestas automáticas', async (t) => {
  const bot = await probarBot(t, () => ({ accion: 'equipo' }));
  await bot.texto('m1', 'Quiero coordinar una visita');
  await bot.drenar({ sinEspera: true });
  await bot.texto('m2', 'Estoy disponible mañana');
  await bot.drenar({ sinEspera: true });
  assert.equal(bot.salidas.length, 1);
  assert.equal(JSON.parse(bot.db.prepare('SELECT estado FROM contacto').get().estado).equipo, true);
});

test('nota de voz se transcribe y puede responderse por audio o texto de respaldo', async (t) => {
  let fallaVoz = false;
  const bot = await probarBot(t, () => ({ accion: 'texto', respuesta: 'Atendemos en el AMBA.' }), {
    descargarMedia: async () => ({ bytes: Buffer.from('mock'), mime: 'audio/ogg' }),
    transcribir: async () => '¿Dónde atienden?',
    voz: async () => {
      if (fallaVoz) throw new Error('simulado');
      return Buffer.from('voz-simulada');
    },
  });
  const audio = { type: 'audio', audio: { link: 'mock' } };
  await bot.post(bot.entrada('audio', audio));
  await bot.drenar({ sinEspera: true });
  assert.equal(bot.consultas[0].mensaje, '¿Dónde atienden?');
  assert.equal(bot.salidas[0].tipo, 'audio');
  fallaVoz = true;
  await bot.post(bot.entrada('audio2', audio));
  await bot.drenar({ sinEspera: true });
  assert.equal(bot.salidas[1].tipo, 'text');
});

test('imagen exige medidas declaradas, usa la foto cuando se pide y sirve el original con vencimiento', async (t) => {
  const archivo = Buffer.from('imagen-de-prueba');
  const bot = await probarBot(t, () => ({ accion: 'imagen', imagen: { descripcion: 'Pared gris', ancho_px: 1081, alto_px: 1921, usar_foto: true } }), {
    descargarMedia: async () => ({ bytes: Buffer.from('foto-adjunta'), mime: 'image/jpeg' }),
    imagen: async (pedido, referencia) => {
      assert.equal(referencia.bytes.toString(), 'foto-adjunta');
      assert.equal(pedido.ancho_px, 1081);
      return archivo;
    },
  });
  await bot.texto('sin-medidas', 'Una imagen gris');
  await bot.drenar({ sinEspera: true });
  assert.equal(bot.salidas[0].tipo, 'text');
  await bot.post(bot.entrada('foto', { type: 'image', image: { link: 'mock', caption: 'Mostrame esta pared en gris, 1081x1921 px' } }));
  await bot.drenar({ sinEspera: true });
  assert.equal(bot.salidas[1].tipo, 'image');
  const url = bot.salidas[1].contenido.caption.match(/http\S+$/)[0];
  const response = await fetch(url);
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="casa-lista-1081x1921.jpg"');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), archivo);
  bot.avanzar(24 * 60 * 60_000);
  assert.equal((await fetch(url)).status, 404);
});

test('la imagen respeta el orden de ancho y alto, la unidad y la última medida indicada', async (t) => {
  let decisiones = 0;
  const pedidos = [];
  const medidas = [[1920, 1080], [1200, 900], [1080, 1920], [1200, 900], [1080, 1920], [800, 1200], [800, 1200], [1200, 1600]];
  const bot = await probarBot(t, () => {
    const [ancho_px, alto_px] = medidas[decisiones++];
    return { accion: 'imagen', imagen: { descripcion: 'Pared gris', ancho_px, alto_px } };
  }, { imagen: async (pedido) => { pedidos.push(pedido); return Buffer.from('imagen'); } });

  await bot.texto('invertido', 'Una imagen de 1080 × 1920 px');
  await bot.drenar({ sinEspera: true });
  await bot.texto('centimetros', 'Quiero 1200 cm por 900 cm');
  await bot.drenar({ sinEspera: true });
  await bot.texto('actualizado', 'Quise decir 1200x900 px para el archivo');
  await bot.drenar({ sinEspera: true });
  await bot.texto('etiquetado', 'Alto 900 y ancho 1200 px');
  await bot.drenar({ sinEspera: true });
  await bot.texto('local', 'Una imagen de 1.080 × 1.920.');
  await bot.drenar({ sinEspera: true });
  await bot.texto('corrige-mismo-turno', 'Ancho 1080 y alto 1920. Corrijo: 800×1200 px');
  await bot.drenar({ sinEspera: true });
  await bot.texto('corrige-ancho', '1200');
  await bot.drenar({ sinEspera: true });
  await bot.texto('corrige-alto', '1600');
  await bot.drenar({ sinEspera: true });

  assert.deepEqual(bot.salidas.map(({ tipo }) => tipo), ['text', 'text', 'text', 'image', 'image', 'image', 'text', 'image']);
  assert.deepEqual(pedidos.map(({ ancho_px, alto_px }) => [ancho_px, alto_px]), [[1200, 900], [1080, 1920], [800, 1200], [1200, 1600]]);
});

test('herramienta de llamada autenticada devuelve el estimado del mismo cotizador', async (t) => {
  const bot = await probarBot(t, () => {});
  const enviar = (token) => fetch(`${bot.origin}/voz/cotizar`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(datos) });
  assert.equal((await enviar('sin-acceso')).status, 401);
  const res = await enviar(config.ELEVENLABS_TOOL_TOKEN);
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).total, cotizar(datos).total);
});

test('FFmpeg y FFprobe conservan píxeles exactos, incluso con dimensiones impares', async () => {
  const base = await ejecutar('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=512x512', '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1']);
  const result = await dimensionarImagen(base, 1081, 1921);
  assert.deepEqual([...result.subarray(0, 3)], [255, 216, 255]);
  await assert.rejects(dimensionarImagen(base, 200, 3900), /medidas_invalidas/);
});

test('YCloud sube OGG y envía audio por ID, con acceso al dominio permitido', async () => {
  const peticiones = [];
  const api = proveedores({ WHATSAPP_NUMBER: numero, YCLOUD_API_KEY: 'key-ficticia' }, async (url, req) => {
    peticiones.push({ url, req });
    return new Response(JSON.stringify({ id: 'media-ficticia' }));
  });
  await api.enviar({ to: cliente }, 'audio', { bytes: Buffer.from('ogg simulado') }, 'turno-ficticio');
  assert.match(peticiones[0].url, /\/media\/%2B15550100100\/upload$/);
  assert.equal(peticiones[0].req.body.get('file').type, 'audio/ogg; codecs=opus');
  assert.match(peticiones[1].url, /\/messages$/);
  assert.deepEqual(JSON.parse(peticiones[1].req.body).audio, { id: 'media-ficticia' });
  await assert.rejects(api.descargarMedia('https://api.ycloud.com.fake.test/v2/whatsapp/media/download/1234', 'audio'), /origen_media/);
  assert.equal(peticiones.length, 2);
});

test('exports n8n inactivos, conservan firma y tienen salida de error', () => {
  for (const file of ['whatsapp.json', 'cotizar-llamada.json']) {
    const flujo = JSON.parse(readFileSync(new URL(`./n8n/${file}`, import.meta.url), 'utf8'));
    const [entrada, http] = flujo.nodes;
    assert.equal(flujo.active, false);
    assert.equal(entrada.parameters.responseMode, 'responseNode');
    assert.equal(http.onError, 'continueErrorOutput');
    if (file === 'whatsapp.json') {
      assert.equal(entrada.parameters.options.rawBody, true);
      assert.equal(http.parameters.contentType, 'binaryData');
      assert.equal(http.parameters.inputDataFieldName, 'data');
    }
    for (const rama of flujo.connections[http.name].main) {
      assert.ok(flujo.nodes.some((node) => node.name === rama[0].node && node.type === 'n8n-nodes-base.respondToWebhook'));
    }
  }
});
