import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { abrirDatos, app } from './server.mjs';

const numero = '+15550100100';
const cliente = '+15550100200';
const firma = 'firma-de-pruebas-whatsapp';
const hora = Date.UTC(2026, 11, 1, 12);
const dia = 24 * 60 * 60_000;
const comoTexto = (respuesta) => ({ accion: 'texto', respuesta });

async function servicio(t, opciones = {}) {
  const { db = abrirDatos(':memory:'), api = {}, configurar = {} } = opciones;
  const mensajes = [];
  const consultas = [];
  const avisos = [];
  let reloj = hora;
  const config = { WHATSAPP_NUMBER: numero, YCLOUD_WEBHOOK_SECRET: firma, ...configurar };
  const { server, drenar, limpiar } = app(config, {
    db, now: () => reloj, informar: (...datos) => avisos.push(datos),
    api: {
      chat: async (historial, texto) => {
        consultas.push({ historial, texto });
        return api.chat ? api.chat(historial, texto) : comoTexto('Contestación');
      },
      enviar: async (destino, tipo, contenido, id) => {
        const mensaje = { destino, tipo, contenido, id };
        if (api.enviar) await api.enviar(mensaje);
        mensajes.push(mensaje);
      },
      descargarMedia: api.descargarMedia,
      imagen: api.imagen,
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let abierto = true;
  const cerrar = async () => {
    if (!abierto) return;
    abierto = false;
    await new Promise((resolve) => server.close(resolve));
    db.close();
  };
  t.after(cerrar);
  const origen = `http://127.0.0.1:${server.address().port}`;
  config.PUBLIC_BASE_URL = origen;
  const firmar = (raw) => {
    const mac = createHmac('sha256', firma).update(`${reloj}.`).update(raw).digest('hex');
    return `t=${reloj},s=${mac}`;
  };
  const enviarRaw = async (raw, original = raw) => fetch(`${origen}/whatsapp/ycloud`, {
    method: 'POST', body: raw, headers: { 'YCloud-Signature': firmar(original) }, signal: AbortSignal.timeout(5_000),
  });
  const evento = (id, datos = {}) => ({
    id: `evento-${id}`, type: 'whatsapp.inbound_message.received', createTime: new Date(reloj).toISOString(),
    whatsappInboundMessage: { id, to: numero, from: cliente, type: 'text', text: { body: id }, ...datos },
  });
  const post = async (payload) => {
    const res = await enviarRaw(JSON.stringify(payload, null, 2));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  };
  return {
    db, cerrar, drenar, limpiar, mensajes, consultas, avisos, enviarRaw, post, evento,
    avanzar(ms) { reloj += ms; },
    eco(sendTime = new Date(reloj).toISOString()) {
      return post({ type: 'whatsapp.smb.message.echoes', whatsappMessage: { from: numero, to: cliente, sendTime } });
    },
  };
}

test('devuelve 401 si cambian los bytes, 400 si el JSON firmado es inválido y 413 para más de 1 MiB', async (t) => {
  const bot = await servicio(t);
  const raw = JSON.stringify(bot.evento('pintura'), null, 2);
  const respuestas = await Promise.all([
    bot.enviarRaw(`${raw}\n`, raw), bot.enviarRaw('{'), bot.enviarRaw('x'.repeat(1024 * 1024 + 1)),
  ]);
  assert.deepEqual(respuestas.map(({ status }) => status), [401, 400, 413]);
  assert.deepEqual(await Promise.all(respuestas.map((res) => res.json())), [
    { error: 'firma_invalida' }, { error: 'json_invalido' }, { error: 'payload_grande' },
  ]);
  assert.equal(bot.db.prepare('SELECT COUNT(*) AS total FROM entrada').get().total, 0);
});

test('dos consumidores concurrentes procesan una sola vez y mantienen el orden de cada contacto', async (t) => {
  const entradaChat = Promise.withResolvers();
  const liberarChat = Promise.withResolvers();
  const bot = await servicio(t, { api: {
    async chat(_historial, texto) {
      if (texto === 'Primera consulta') {
        entradaChat.resolve();
        await liberarChat.promise;
      }
      return comoTexto(texto);
    },
  } });
  const primero = bot.evento('uno', { wamid: 'mismo-wamid', text: { body: 'Primera consulta' } });
  await Promise.all(Array.from({ length: 6 }, (_, i) => bot.post({ ...primero, id: `evento-duplicado-${i}` })));
  const primerDrenado = bot.drenar({ sinEspera: true });
  try {
    await entradaChat.promise;
    await bot.post(bot.evento('Segundo mensaje'));
    await bot.post(bot.evento('Otro contacto', { from: '+15550100300' }));
    await bot.drenar({ sinEspera: true });
    assert.deepEqual(bot.consultas.map(({ texto }) => texto), ['Primera consulta', 'Otro contacto']);
  } finally {
    liberarChat.resolve();
    await primerDrenado;
  }
  await bot.drenar({ sinEspera: true });
  assert.deepEqual(bot.mensajes.map(({ contenido }) => contenido.texto), ['Otro contacto', 'Primera consulta', 'Segundo mensaje']);
  assert.equal(new Set(bot.mensajes.map(({ id }) => id)).size, 3);
});

test('usa orden de envío aunque los webhooks lleguen invertidos', async (t) => {
  const bot = await servicio(t);
  await bot.post(bot.evento('Corrección más reciente', { sendTime: new Date(hora - 500).toISOString() }));
  await bot.post(bot.evento('Primer dato', { sendTime: new Date(hora - 1000).toISOString() }));
  bot.avanzar(8_001);
  await bot.drenar();
  assert.equal(bot.consultas[0]?.texto, 'Primer dato\nCorrección más reciente');
});

test('un mensaje rezagado que caduca en la cola deja procesar el mensaje fresco', async (t) => {
  const bot = await servicio(t);
  await bot.post(bot.evento('Mensaje fresco'));
  await bot.post(bot.evento('Mensaje viejo', { sendTime: new Date(hora - dia + 1000).toISOString() }));
  bot.avanzar(8_001);
  await bot.drenar();
  assert.deepEqual(bot.consultas.map(({ texto }) => texto), ['Mensaje fresco']);
  assert.equal(bot.mensajes.length, 1);
});

test('una ráfaga que supera el límite conserva completa la corrección más reciente', async (t) => {
  const bot = await servicio(t);
  const correccion = 'Corrijo: son 45 metros cuadrados. Quiero hablar con el equipo.';
  await bot.post(bot.evento('detalle-uno', { text: { body: 'A'.repeat(4200) } }));
  await bot.post(bot.evento('detalle-dos', { text: { body: 'B'.repeat(4200) } }));
  await bot.post(bot.evento('correccion', { text: { body: correccion } }));
  await bot.drenar({ sinEspera: true });
  const texto = bot.consultas[0]?.texto;
  assert.equal(texto.length, 6000);
  assert.ok(texto.endsWith(correccion));
});

test('la pausa manual durante el modelo impide el envío y evita una respuesta fantasma en memoria', async (t) => {
  const modelo = Promise.withResolvers();
  const llamado = Promise.withResolvers();
  const bot = await servicio(t, { api: {
    chat(_historial, texto) {
      if (texto !== 'Consulta inicial') return comoTexto('Segunda respuesta');
      llamado.resolve();
      return modelo.promise;
    },
  } });
  await bot.post(bot.evento('Consulta inicial'));
  const drenado = bot.drenar({ sinEspera: true });
  try {
    await llamado.promise;
    await bot.eco();
  } finally {
    modelo.resolve(comoTexto('Texto que el cliente jamás recibió'));
    await drenado;
  }
  assert.equal(bot.mensajes.length, 0);
  bot.avanzar(300_001);
  await bot.post(bot.evento('Seguimiento'));
  await bot.drenar({ sinEspera: true });
  assert.deepEqual(bot.consultas[1]?.historial, []);
  assert.equal(bot.mensajes[0]?.contenido.texto, 'Segunda respuesta');
});

test('una fecha futura en el eco manual no bloquea al cliente más de cinco minutos', async (t) => {
  const bot = await servicio(t);
  await bot.eco(new Date(hora + 7 * dia).toISOString());
  bot.avanzar(299_999);
  await bot.post(bot.evento('Mientras contesta el equipo'));
  await bot.drenar({ sinEspera: true });
  assert.equal(bot.consultas.length, 0);
  bot.avanzar(2);
  await bot.post(bot.evento('Se reanudó el bot'));
  await bot.drenar({ sinEspera: true });
  assert.deepEqual(bot.consultas.map(({ texto }) => texto), ['Se reanudó el bot']);
});

test('una foto se mantiene disponible tras una caída de DeepSeek y vence al cumplir una hora', async (t) => {
  let generadas = 0;
  const bot = await servicio(t, { configurar: { OPENAI_API_KEY: 'proveedor-simulado' }, api: {
    chat(_historial, texto) {
      if (texto.includes('adjuntó')) throw new Error('deepseek_simulado');
      return { accion: 'imagen', imagen: { descripcion: 'Pared gris', ancho_px: 1080, alto_px: 1920, usar_foto: true } };
    },
    async descargarMedia(link, tipo) {
      assert.equal(link, 'foto-referencia');
      assert.equal(tipo, 'image');
      return { bytes: Buffer.from('referencia'), mime: 'image/jpeg' };
    },
    async imagen(_datos, referencia) {
      assert.equal(referencia?.bytes.toString(), 'referencia');
      generadas++;
      return Buffer.from('arte-de-prueba');
    },
  } });
  await bot.post(bot.evento('foto', { type: 'image', text: undefined, image: { link: 'foto-referencia' } }));
  await bot.drenar({ sinEspera: true });
  assert.equal(bot.mensajes[0]?.tipo, 'text');
  await bot.post(bot.evento('Pared gris, 1080 x 1920 píxeles'));
  await bot.drenar({ sinEspera: true });
  assert.equal(bot.mensajes[1]?.tipo, 'image');
  bot.avanzar(60 * 60_000 + 1);
  bot.limpiar();
  await bot.post(bot.evento('Ahora en blanco, 1080 x 1920 píxeles'));
  await bot.drenar({ sinEspera: true });
  assert.equal(bot.mensajes[2]?.tipo, 'text');
  assert.equal(generadas, 1);
});

test('al reiniciar con SQLite persiste el pendiente y no reenvía el turno de entrega incierta', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-lista-cola-'));
  const ruta = join(dir, 'cola.sqlite');
  const primero = await servicio(t, { db: abrirDatos(ruta) });
  let segundo;
  try {
    await primero.post(primero.evento('turno-interrumpido'));
    primero.db.prepare("UPDATE entrada SET estado = 'procesando' WHERE id = ?").run('turno-interrumpido');
    await primero.post(primero.evento('turno-pendiente'));
    await primero.cerrar();
    segundo = await servicio(t, { db: abrirDatos(ruta) });
    await segundo.post(segundo.evento('turno-interrumpido'));
    await segundo.drenar({ sinEspera: true });
    assert.deepEqual(segundo.consultas.map(({ texto }) => texto), ['turno-pendiente']);
    assert.deepEqual(Array.from(segundo.db.prepare('SELECT estado FROM entrada ORDER BY id').all(), ({ estado }) => estado), ['incierto', 'procesado']);
    assert.equal(segundo.db.prepare("SELECT mensaje FROM entrada WHERE id = 'turno-interrumpido'").get().mensaje, '{}');
  } finally {
    await primero.cerrar();
    await segundo?.cerrar();
    unlinkSync(ruta);
    rmdirSync(dir);
  }
});

test('un rechazo de envío no se reintenta ante redelivery y permite plan B en el próximo mensaje', async (t) => {
  let intentos = 0;
  const bot = await servicio(t, { api: {
    chat() { throw new Error('deepseek_simulado'); },
    enviar() { if (++intentos === 1) throw new Error('ycloud_simulado'); },
  } });
  const primero = bot.evento('primero');
  await bot.post(primero);
  await bot.drenar({ sinEspera: true });
  await bot.post(primero);
  await bot.drenar({ sinEspera: true });
  assert.equal(intentos, 1);
  assert.equal(bot.db.prepare('SELECT estado FROM entrada').get().estado, 'incierto');
  await bot.post(bot.evento('siguiente'));
  await bot.drenar({ sinEspera: true });
  assert.equal(intentos, 2);
  assert.match(bot.mensajes[0]?.contenido.texto, /inconveniente técnico/);
});

test('si falla SQLite al reclamar parte del turno, queda completo para reintentar', async (t) => {
  const bot = await servicio(t);
  await bot.post(bot.evento('Primero'));
  await bot.post(bot.evento('Segundo'));
  bot.db.exec(`CREATE TRIGGER falla_prueba BEFORE UPDATE ON entrada
    WHEN NEW.id = 'Segundo' AND NEW.estado = 'procesando' BEGIN
      SELECT RAISE(ABORT, 'falla de almacenamiento simulada');
    END;`);
  await assert.rejects(bot.drenar({ sinEspera: true }), /almacenamiento simulada/);
  assert.deepEqual(Array.from(bot.db.prepare('SELECT estado FROM entrada ORDER BY id').all(), ({ estado }) => estado), ['pendiente', 'pendiente']);
  bot.db.exec('DROP TRIGGER falla_prueba');
  await bot.drenar({ sinEspera: true });
  assert.deepEqual(bot.consultas.map(({ texto }) => texto), ['Primero\nSegundo']);
  assert.equal(bot.mensajes.length, 1);
});

test('la memoria de un turno parcialmente enviado conserva sólo el texto aceptado', async (t) => {
  const primerBloque = 'a'.repeat(890);
  const segundoBloque = 'b'.repeat(890);
  const bot = await servicio(t, { api: {
    chat(_historial, texto) {
      return comoTexto(texto === 'Primero' ? `${primerBloque}\n\n${segundoBloque}` : 'Segunda respuesta');
    },
    enviar({ contenido }) {
      if (contenido.texto === segundoBloque) throw new Error('fallo al enviar segunda burbuja');
    },
  } });
  await bot.post(bot.evento('Primero'));
  await bot.drenar({ sinEspera: true });
  assert.equal(bot.mensajes.length, 1);
  await bot.post(bot.evento('Segundo'));
  await bot.drenar({ sinEspera: true });
  assert.deepEqual(bot.consultas[1]?.historial, [
    { role: 'user', content: 'Primero' }, { role: 'assistant', content: primerBloque },
  ]);
});

test('respuesta de modelo que contiene sólo un separador activa el plan B', async (t) => {
  const bot = await servicio(t, { api: { chat: () => comoTexto('— — —') } });
  await bot.post(bot.evento('Pido información'));
  await bot.drenar({ sinEspera: true });
  assert.match(bot.mensajes[0]?.contenido.texto, /inconveniente técnico/);
});

test('registra fallos de entrega propios sin volcar el cuerpo del mensaje a los logs', async (t) => {
  const bot = await servicio(t);
  const id = `casalista-${'c'.repeat(28)}-1`;
  const fallo = (whatsappMessage) => ({ type: 'whatsapp.message.updated', whatsappMessage });
  await bot.post(fallo({ status: 'failed', externalId: id, errorCode: '131000', text: { body: 'contenido privado de muestra' } }));
  await bot.post(fallo({ status: 'failed', externalId: id, from: '+15550100300', errorCode: 'FUERA_DE_CUENTA' }));
  await bot.post(fallo({ status: 'failed', externalId: 'otro-bot', errorCode: 'FUERA_DE_CUENTA' }));
  await bot.post(fallo({ status: 'sent', externalId: id, errorCode: 'NO_FALLO' }));
  await bot.post(fallo({ status: 'failed', externalId: id, errorCode: 'dato personal de muestra' }));
  assert.deepEqual(bot.avisos, [
    ['entrega_ycloud_fallida', id, '131000'], ['entrega_ycloud_fallida', id, 'SIN_CODIGO'],
  ]);
  assert.equal(bot.db.prepare('SELECT COUNT(*) AS total FROM entrada').get().total, 0);
});

test('usuarios sin teléfono se responden por su BSUID y no mezclan el historial', async (t) => {
  const bot = await servicio(t);
  await bot.post(bot.evento('Primer usuario', { from: undefined, fromUserId: 'AR.ejemplo1' }));
  await bot.post(bot.evento('Segundo usuario', { from: undefined, fromParentUserId: 'AR.ejemplo2' }));
  await bot.drenar({ sinEspera: true });
  assert.deepEqual(bot.mensajes.map(({ destino }) => destino), [{ recipient: 'AR.ejemplo1' }, { recipient: 'AR.ejemplo2' }]);
  assert.deepEqual(bot.consultas.map(({ historial }) => historial), [[], []]);
});
