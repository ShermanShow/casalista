import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { cotizar, resumenCotizacion } from './casa-lista.mjs';
import { AGRUPACION_MS, PAUSA_MANUAL_MS, PLAN_B_MS, FALLBACK, burbujas, identificarContacto, firmaValida } from './nexbot.mjs';
import { medidasImagen, proveedores } from './proveedores.mjs';

const HORA = 60 * 60_000;
const DIA = 24 * HORA;
const MAX_BYTES = 1024 * 1024;
const estadoInicial = { historial: [], pausa: 0, fallback: 0, foto: null, equipo: false };
const recortar = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';

const inicioMedida = '(?<!\\d|\\d[.,])';
const medida = '([1-3][.,]\\d{3}|\\d{3,4})(?!\\d|[.,]\\d)(?:\\s*(px|p[ií]xeles?|mm|cm|metros?|cent[ií]metros?|mil[ií]metros?|pulgadas?|m)\\b)?';
const enPixeles = (unidad) => !unidad || /^(px|p[ií]xeles?)$/iu.test(unidad);
const leerMedida = (valor, unidad) => enPixeles(unidad) ? Number(valor.replace(/[.,]/g, '')) : 0;
const parMedidas = new RegExp(`${inicioMedida}${medida}\\s*(?:x|×|\\bpor\\b)\\s*${medida}`, 'giu');
const medidasBreves = /^(\d{3,4})(?:\s*px)?(?:\s+(\d{3,4})(?:\s*px)?)?$/i;

function ejeIndicado(texto, eje) {
  const antes = new RegExp(`\\b${eje}\\s*(?:(?:de|[:=])\\s*)?${medida}`, 'giu');
  const despues = new RegExp(`${inicioMedida}${medida}\\s*(?:de\\s+)?${eje}\\b`, 'giu');
  const dato = [...texto.matchAll(antes), ...texto.matchAll(despues)].sort((a, b) => a.index - b.index).at(-1);
  return dato ? { posicion: dato.index, valor: leerMedida(dato[1], dato[2]) } : undefined;
}

function coincideMedida(imagen, turnos) {
  const ultimas = turnos.at(-1)?.trim().match(medidasBreves);
  if (ultimas) {
    const anterior = turnos.at(-2)?.trim().match(medidasBreves);
    const [ancho, alto] = ultimas[2] ? ultimas.slice(1) : [anterior?.[2] ? undefined : anterior?.[1], ultimas[1]];
    return Number(ancho) === imagen.ancho_px && Number(alto) === imagen.alto_px;
  }
  let ancho;
  let alto;
  for (const texto of turnos.toReversed()) {
    const par = [...texto.matchAll(parMedidas)].at(-1);
    const datoAncho = ejeIndicado(texto, 'ancho');
    const datoAlto = ejeIndicado(texto, 'alto');
    ancho ??= par && par.index > (datoAncho?.posicion ?? -1) ? leerMedida(par[1], par[2]) : datoAncho?.valor;
    alto ??= par && par.index > (datoAlto?.posicion ?? -1) ? leerMedida(par[3], par[4]) : datoAlto?.valor;
    if (ancho !== undefined && alto !== undefined) break;
  }
  if (ancho !== undefined || alto !== undefined) return ancho === imagen.ancho_px && alto === imagen.alto_px;

  // Admite respuestas breves separadas a las preguntas del bot, en orden ancho y alto.
  const nums = turnos.flatMap((texto) => texto.trim().match(medidasBreves)?.slice(1).filter(Boolean) || []);
  return Number(nums.at(-2)) === imagen.ancho_px && Number(nums.at(-1)) === imagen.alto_px;
}

export function abrirDatos(ruta) {
  if (ruta !== ':memory:') mkdirSync(dirname(resolve(ruta)), { recursive: true });
  const db = new DatabaseSync(ruta);
  db.exec(`
    PRAGMA busy_timeout = 2000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS entrada (id TEXT PRIMARY KEY, contacto TEXT NOT NULL, hora INTEGER NOT NULL, mensaje TEXT NOT NULL, estado TEXT NOT NULL DEFAULT 'pendiente');
    CREATE INDEX IF NOT EXISTS entrada_pendiente ON entrada (estado, contacto, hora);
    CREATE TABLE IF NOT EXISTS contacto (id TEXT PRIMARY KEY, estado TEXT NOT NULL, hora INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS descarga (token TEXT PRIMARY KEY, bytes BLOB NOT NULL, nombre TEXT NOT NULL, vence INTEGER NOT NULL);
  `);
  return db;
}

export function app(env, { db, api = proveedores(env), now = Date.now, informar = console.error } = {}) {
  const activos = new Set();
  const consultar = db.prepare('SELECT estado FROM contacto WHERE id = ?');
  const guardar = db.prepare('INSERT INTO contacto VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET estado = excluded.estado, hora = excluded.hora');
  const leer = (id) => ({ ...estadoInicial, ...JSON.parse(consultar.get(id)?.estado || '{}') });
  const save = (id, state) => guardar.run(id, JSON.stringify(state), now());
  const agregar = db.prepare('INSERT OR IGNORE INTO entrada (id, contacto, hora, mensaje) VALUES (?, ?, ?, ?)');
  const pendientes = db.prepare(`SELECT contacto FROM entrada WHERE estado = 'pendiente'
    GROUP BY contacto HAVING MAX(hora) <= ? OR MIN(hora) <= ? ORDER BY MIN(hora) LIMIT 50`);
  const turno = db.prepare("SELECT id, mensaje FROM entrada WHERE estado = 'pendiente' AND contacto = ? ORDER BY hora, rowid LIMIT 12");
  const marcar = db.prepare(`UPDATE entrada SET estado = ?1, mensaje = CASE WHEN ?1 = 'procesando' THEN mensaje ELSE '{}' END
    WHERE id IN (SELECT value FROM json_each(?2))`);
  const insertarDescarga = db.prepare('INSERT INTO descarga VALUES (?, ?, ?, ?)');

  // Una instancia por base de datos. Una entrega interrumpida puede haber salido.
  db.exec("UPDATE entrada SET estado = 'incierto', mensaje = '{}' WHERE estado = 'procesando'");

  async function responder(clave, rows) {
    const ahora = now();
    const mensajes = rows.map(({ mensaje }) => JSON.parse(mensaje))
      .filter(({ fecha }) => ahora - fecha < DIA)
      .sort((a, b) => a.fecha - b.fecha);
    const ultimo = mensajes.at(-1);
    const estado = leer(clave);
    if (!ultimo || estado.equipo || estado.pausa > ahora) return;
    const id = createHash('sha256').update(rows.map((r) => r.id).join('\n')).digest('hex').slice(0, 28);
    let texto = '';
    const entregadas = [];
    const vigente = () => {
      const actual = leer(clave);
      return actual.pausa <= now() && !actual.equipo && now() - ultimo.fecha < DIA;
    };
    const enviar = async (tipo, contenido, parte, memoria) => {
      if (!vigente()) return false;
      await api.enviar(ultimo.destino, tipo, contenido, `casalista-${id}-${parte}`);
      if (memoria) {
        entregadas.push(memoria);
        save(clave, {
          ...leer(clave),
          historial: [...estado.historial, { role: 'user', content: texto }, { role: 'assistant', content: entregadas.join('\n\n') }].slice(-12),
        });
      }
      return true;
    };
    const enviarTexto = async (texto) => {
      let index = 0;
      for (const mensaje of burbujas(texto)) {
        if (!(await enviar('text', { texto: mensaje }, ++index, mensaje))) break;
      }
    };

    let foto = estado.foto;
    let decision;
    try {
      const partes = [];
      for (const msg of mensajes) {
        if (msg.tipo === 'audio') {
          try {
            const transcrito = await api.transcribir(await api.descargarMedia(msg.link, 'audio'));
            partes.push(recortar(transcrito, 2500) || '[audio sin palabras reconocibles]');
          } catch {
            partes.push('[audio que no se pudo transcribir; pedí que lo reenvíe o lo escriba]');
          }
        } else if (msg.tipo === 'image') {
          const vence = msg.fecha + HORA;
          if (msg.link && vence > now() && vence >= (foto?.vence || 0)) foto = { link: msg.link, vence };
          partes.push(`[adjuntó una foto de referencia] ${msg.texto}`);
        } else partes.push(msg.texto);
      }
      if (foto !== estado.foto) save(clave, { ...leer(clave), foto });
      texto = partes.filter(Boolean).join('\n').slice(-6000).replace(/^[\uDC00-\uDFFF]/, '');
      if (!texto) return;
      if (!vigente()) return;
      decision = await api.chat(estado.historial, texto);
      if (!decision || !['texto', 'audio', 'equipo', 'cotizar', 'imagen'].includes(decision.accion)) throw new Error('respuesta_invalida');
      if (['texto', 'audio'].includes(decision.accion) && !burbujas(recortar(decision.respuesta, 2800)).length) throw new Error('respuesta_vacia');
    } catch (error) {
      informar('chat_fallido', error.name);
      if (estado.fallback <= now() - PLAN_B_MS && await enviar('text', { texto: FALLBACK }, 'plan-b')) {
        save(clave, { ...leer(clave), fallback: now() });
      }
      return;
    }

    let respuesta = recortar(decision.respuesta, 2800);
    let envioPersonalizado = false;
    if (decision.accion === 'equipo') respuesta = 'Le dejé tu consulta al equipo de Casa Lista para que siga por acá.';
    if (decision.accion === 'cotizar') respuesta = resumenCotizacion(cotizar(decision.datos));
    if (decision.accion === 'imagen') {
      const imagen = decision.imagen ?? {};
      const turnos = estado.historial.filter(({ role }) => role === 'user').slice(-2).map(({ content }) => content);
      if (!medidasImagen(imagen) || !coincideMedida(imagen, [...turnos, texto]) || !recortar(imagen.descripcion, 1200)) {
        respuesta = 'Decime qué querés visualizar y el ancho y alto en píxeles. Puedo generar imágenes de 256 a 3840 px por lado, con una proporción de hasta 3 a 1 y un máximo de 8,3 megapíxeles.';
      } else if (!env.OPENAI_API_KEY || !env.PUBLIC_BASE_URL) {
        respuesta = 'Por el momento no tengo disponible la generación de imágenes.';
      } else {
        let bytes;
        try {
          if (imagen.usar_foto === true && !(foto?.vence > now())) throw new Error('referencia_vencida');
          const referencia = imagen.usar_foto === true ? await api.descargarMedia(foto.link, 'image') : undefined;
          bytes = await api.imagen(imagen, referencia);
        } catch (error) {
          informar('imagen_fallida', error.name);
          respuesta = 'No pude generar la imagen. Si estabas usando una foto, probá adjuntándola de nuevo junto con el pedido.';
        }
        if (bytes && vigente()) {
          const token = randomBytes(24).toString('hex');
          const medidas = `${imagen.ancho_px}×${imagen.alto_px}`;
          const nombre = `casa-lista-${imagen.ancho_px}x${imagen.alto_px}.jpg`;
          insertarDescarga.run(token, bytes, nombre, now() + DIA);
          const url = new URL(`/descargas/${token}`, env.PUBLIC_BASE_URL);
          const memoria = `Simulación visual de ${medidas} px.`;
          respuesta = `${memoria} Descargá el JPG con las medidas exactas: ${url.href}`;
          envioPersonalizado = await enviar('image', { bytes, caption: respuesta }, 'imagen', memoria);
        }
      }
    }

    if (decision.accion === 'equipo' && vigente()) {
      const actual = leer(clave);
      save(clave, { ...actual, equipo: true, destino: ultimo.destino, motivo: texto.slice(0, 500) });
      await api.enviar(ultimo.destino, 'text', { texto: respuesta }, `casalista-${id}-equipo`);
      return;
    }
    const usarAudio = decision.accion === 'audio' || (ultimo.tipo === 'audio' && ['texto', 'cotizar'].includes(decision.accion));
    if (usarAudio && respuesta && vigente()) {
      let voz;
      try { voz = await api.voz(respuesta.replace(/[*_]/g, '')); }
      catch (error) { informar('voz_fallida', error.name); }
      if (voz?.length) envioPersonalizado = await enviar('audio', { bytes: voz }, 'audio', respuesta);
    }
    if (!envioPersonalizado && respuesta) await enviarTexto(respuesta);
  }

  async function drenar({ sinEspera = false } = {}) {
    const corte = now() - (sinEspera ? 0 : AGRUPACION_MS);
    const trabajos = [];
    for (const { contacto } of pendientes.all(corte, now() - 20_000)) {
      if (activos.size >= 4) break;
      if (activos.has(contacto)) continue;
      const rows = turno.all(contacto);
      const ids = JSON.stringify(rows.map(({ id }) => id));
      marcar.run('procesando', ids);
      activos.add(contacto);
      trabajos.push((async () => {
        let resultado = 'procesado';
        try { await responder(contacto, rows); }
        catch (error) {
          resultado = 'incierto';
          informar('entrega_incierta', error.name);
        } finally {
          try { marcar.run(resultado, ids); }
          finally { activos.delete(contacto); }
        }
      })());
    }
    await Promise.all(trabajos);
  }

  function registrar(evento) {
    if (evento?.type === 'whatsapp.message.updated') {
      const msg = evento.whatsappMessage;
      if (msg && (!msg.from || msg.from === env.WHATSAPP_NUMBER) && /^casalista-[a-f0-9]{28}-[a-z0-9-]+$/.test(msg.externalId || '') && msg.status === 'failed') {
        const code = /^[A-Z\d_]{1,64}$/.test(msg.errorCode || '') ? msg.errorCode : 'SIN_CODIGO';
        informar('entrega_ycloud_fallida', msg.externalId, code);
      }
      return;
    }
    if (evento?.type === 'whatsapp.smb.message.echoes') {
      const echo = evento.whatsappMessage;
      if (echo?.from !== env.WHATSAPP_NUMBER) return;
      const contact = identificarContacto(echo.to, echo.toUserId);
      if (!contact) return;
      const actual = leer(contact.clave);
      const hora = Date.parse(echo.sendTime || evento.createTime || '');
      const limite = now();
      const inicio = Number.isFinite(hora) ? Math.min(hora, limite) : limite;
      save(contact.clave, { ...actual, pausa: Math.max(actual.pausa, inicio + PAUSA_MANUAL_MS) });
      return;
    }
    if (evento?.type !== 'whatsapp.inbound_message.received') return;
    const msg = evento.whatsappInboundMessage;
    if (!msg || msg.to !== env.WHATSAPP_NUMBER || msg.groupId || !['text', 'audio', 'image'].includes(msg.type)) return;
    const contact = identificarContacto(msg.from, msg.fromUserId || msg.fromParentUserId);
    const id = recortar(msg.wamid || msg.id || evento.id, 512);
    if (!contact || !id) return;
    const fecha = Date.parse(msg.sendTime || evento.createTime || '');
    if (!Number.isFinite(fecha) || fecha > now() + 300_000 || now() - fecha >= DIA) return;
    agregar.run(id, contact.clave, now(), JSON.stringify({
      fecha, destino: contact.destino, tipo: msg.type,
      texto: recortar(msg.text?.body ?? msg.image?.caption, 4500),
      link: recortar(msg.audio?.link ?? msg.image?.link, 4500),
    }));
  }

  function limpiar() {
    db.prepare('DELETE FROM descarga WHERE vence <= ?').run(now());
    db.prepare("DELETE FROM entrada WHERE estado <> 'procesando' AND hora < ?").run(now() - 7 * DIA);
    db.prepare('DELETE FROM contacto WHERE hora < ?').run(now() - 7 * DIA);
    db.prepare("UPDATE contacto SET estado = json_set(estado, '$.foto', NULL) WHERE json_extract(estado, '$.foto.vence') <= ?").run(now());
  }

  async function handler(req, res) {
    const send = (status, json) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(json));
    if (req.method === 'GET' && req.url === '/salud') return send(200, { ok: true });
    const descarga = req.method === 'GET' && req.url?.match(/^\/descargas\/([a-f0-9]{48})$/);
    if (descarga) {
      const archivo = db.prepare('SELECT bytes, nombre FROM descarga WHERE token = ? AND vence > ?').get(descarga[1], now());
      if (!archivo) return send(404, { error: 'archivo_no_disponible' });
      return res.writeHead(200, {
        'Content-Type': 'image/jpeg', 'Content-Disposition': `attachment; filename="${archivo.nombre}"`,
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Length': archivo.bytes.length,
      }).end(archivo.bytes);
    }
    if (req.method !== 'POST' || !['/whatsapp/ycloud', '/voz/cotizar'].includes(req.url)) return send(404, { error: 'ruta_no_encontrada' });
    if (req.url === '/voz/cotizar') {
      const recibido = Buffer.from(req.headers.authorization || '');
      const esperado = Buffer.from(`Bearer ${env.ELEVENLABS_TOOL_TOKEN || ''}`);
      if (!env.ELEVENLABS_TOOL_TOKEN || recibido.length !== esperado.length || !timingSafeEqual(recibido, esperado)) {
        return send(401, { error: 'credencial_invalida' });
      }
    }
    if (Number(req.headers['content-length']) > MAX_BYTES) return send(413, { error: 'payload_grande' });
    let size = 0;
    const chunks = [];
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > MAX_BYTES) {
        res.setHeader('Connection', 'close');
        return send(413, { error: 'payload_grande' });
      }
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks, size);
    if (req.url === '/whatsapp/ycloud' && !firmaValida(raw, req.headers['ycloud-signature'], env.YCLOUD_WEBHOOK_SECRET, now())) {
      return send(401, { error: 'firma_invalida' });
    }
    let payload;
    try { payload = JSON.parse(raw); }
    catch { return send(400, { error: 'json_invalido' }); }
    if (req.url === '/voz/cotizar') {
      const resultado = cotizar(payload);
      return send(200, { ...resultado, respuesta: resumenCotizacion(resultado) });
    }
    registrar(payload);
    return send(200, { ok: true });
  }

  const server = createServer((req, res) => {
    handler(req, res).catch(() => {
      informar('webhook_fallido');
      if (!res.headersSent) res.writeHead(500).end();
      else res.destroy();
    });
  });
  server.requestTimeout = 20_000;
  return { server, drenar, limpiar };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const ruta = env.BOT_DB || fileURLToPath(new URL('.data/bot.sqlite', import.meta.url));
  if (process.argv[2] === '--equipo' || process.argv[2] === '--cerrar') {
    const db = abrirDatos(ruta);
    if (process.argv[2] === '--equipo') {
      const rows = db.prepare("SELECT id, estado, hora FROM contacto WHERE json_extract(estado, '$.equipo') = 1 ORDER BY hora").all();
      console.log(JSON.stringify(rows.map(({ id, estado, hora }) => {
        const { destino, motivo } = JSON.parse(estado);
        return { id, hora: new Date(hora).toISOString(), destino, motivo };
      }), null, 2));
    } else {
      db.prepare("UPDATE contacto SET estado = json_remove(json_set(estado, '$.equipo', json('false'), '$.pausa', ?), '$.motivo', '$.destino') WHERE id = ?")
        .run(Date.now() + PAUSA_MANUAL_MS, process.argv[3] || '');
    }
    db.close();
  } else {
    const requisitos = ['WHATSAPP_NUMBER', 'YCLOUD_API_KEY', 'YCLOUD_WEBHOOK_SECRET', 'DEEPSEEK_API_KEY', 'ELEVENLABS_API_KEY', 'ELEVENLABS_VOICE_ID', 'ELEVENLABS_TOOL_TOKEN'];
    const faltan = requisitos.filter((v) => !env[v]);
    if (faltan.length || !/^\+[1-9]\d{6,14}$/.test(env.WHATSAPP_NUMBER || '')) {
      throw new Error(`Configuración de Casa Lista incompleta: ${faltan.join(', ') || 'WHATSAPP_NUMBER debe estar en E.164'}`);
    }
    if (env.OPENAI_API_KEY && (!env.PUBLIC_BASE_URL || new URL(env.PUBLIC_BASE_URL).protocol !== 'https:')) {
      throw new Error('PUBLIC_BASE_URL debe ser HTTPS para las descargas de imágenes.');
    }
    const { server, drenar, limpiar } = app(env, { db: abrirDatos(ruta) });
    limpiar();
    const worker = setInterval(() => void drenar().catch(() => console.error('cola_fallida')), 750);
    const limpieza = setInterval(limpiar, 60 * 60_000);
    server.on('close', () => { clearInterval(worker); clearInterval(limpieza); });
    server.listen(Number(env.PORT || 8788), env.HOST || '127.0.0.1', () => console.log('Casa Lista en ejecución.'));
  }
}
