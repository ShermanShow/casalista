import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dimensionarImagen, ejecutar, leerBytes, medidasImagen, proveedores } from './proveedores.mjs';

const numero = '+15550100100';
const cliente = '+15550100200';
const env = {
  WHATSAPP_NUMBER: numero,
  YCLOUD_API_KEY: 'ycloud-ficticia',
  ELEVENLABS_API_KEY: 'eleven-ficticia',
  ELEVENLABS_VOICE_ID: 'voz-ficticia',
  OPENAI_API_KEY: 'openai-ficticia',
  DEEPSEEK_API_KEY: 'deepseek-ficticia',
};
const link = 'https://api.ycloud.com/v2/whatsapp/media/download/712063723747110?sig=simulada&payload=simulado';
const pedido = { descripcion: 'Una pared gris', ancho_px: 1081, alto_px: 1921 };

function simular(...respuestas) {
  const llamadas = [];
  const api = proveedores(env, async (url, req) => {
    llamadas.push({ url, req });
    assert.ok(respuestas.length, `Request inesperado a ${new URL(url).pathname}`);
    return respuestas.shift();
  });
  return { api, llamadas };
}

async function probarArchivo(bytes) {
  const salida = await ejecutar('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_name,width,height,channels,sample_rate:format=format_name',
    '-of', 'json', '-i', 'pipe:0',
  ], bytes);
  return JSON.parse(salida.toString('utf8'));
}

const generarFixturePng = (filter) => ejecutar('ffmpeg', [
  '-v', 'error', '-f', 'lavfi', '-i', filter, '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
]);

test('limita tanto los cuerpos declarados como los descargados por chunks y libera el stream', async () => {
  for (const largoDeclarado of [undefined, '999']) {
    let cancelado = false;
    const bytes = new ReadableStream({
      pull(controller) { controller.enqueue(Buffer.from('123456')); },
      cancel() { cancelado = true; },
    });
    const headers = largoDeclarado ? { 'content-length': largoDeclarado } : {};
    await assert.rejects(leerBytes(new Response(bytes, { headers }), 10), /archivo_grande/);
    assert.equal(cancelado, true);
  }
  await assert.rejects(leerBytes(new Response(null, { status: 204 }), 10), /archivo_vacio/);
  assert.equal((await leerBytes(new Response('1234567890'), 10)).toString(), '1234567890');
});

test('descarga medios YCloud válidos con autenticación, MIME normalizado y redirecciones bloqueadas', async () => {
  const bytes = Buffer.from([0xaa, 0xbb, 0xcc]);
  const { api, llamadas } = simular(new Response(bytes, { headers: { 'Content-Type': ' Audio/OGG ; codecs=opus' } }));
  const recibido = await api.descargarMedia(link, 'audio');
  assert.deepEqual(recibido, { bytes, mime: 'audio/ogg' });
  assert.equal(llamadas[0].url, link);
  assert.deepEqual(llamadas[0].req.headers, { 'X-API-Key': env.YCLOUD_API_KEY });
  assert.equal(llamadas[0].req.redirect, 'error');
  assert.ok(llamadas[0].req.signal instanceof AbortSignal);
});

test('rechaza destinos de descarga no oficiales antes de entregar la clave de YCloud', async () => {
  const { api, llamadas } = simular();
  for (const origen of [
    'https://api.ycloud.com.invalid/v2/whatsapp/media/download/123',
    'https://api.ycloud.com@unrelated.invalid/v2/whatsapp/media/download/123',
    'https://usuario:clave@api.ycloud.com/v2/whatsapp/media/download/123',
    'https://api.ycloud.com:8443/v2/whatsapp/media/download/123',
    'https://api.ycloud.com/v2/whatsapp/messages',
    'https://api.ycloud.com/v2/whatsapp/media/download/%2F123',
    'http://api.ycloud.com/v2/whatsapp/media/download/123',
    'no es una URL',
  ]) await assert.rejects(api.descargarMedia(origen, 'image'), /origen_media_no_admitido/);
  await assert.rejects(api.descargarMedia(link, 'document'), /tipo_media_invalido/);
  assert.equal(llamadas.length, 0);
});

test('descarga YCloud rechaza MIME ajeno y no reexpone el cuerpo de un error del proveedor', async () => {
  const { api } = simular(
    new Response('html', { headers: { 'content-type': 'text/html' } }),
    new Response('dato-sensible-del-proveedor', { status: 429 }),
    new Response('demasiado', { headers: { 'content-type': 'image/jpeg', 'content-length': '5000001' } }),
    new Response(null, { status: 302, headers: { Location: 'https://unrelated.invalid/' } }),
  );
  await assert.rejects(api.descargarMedia(link, 'image'), /formato_media_no_admitido/);
  await assert.rejects(api.descargarMedia(link, 'image'), { message: 'http_api.ycloud.com_429' });
  await assert.rejects(api.descargarMedia(link, 'image'), /archivo_grande/);
  await assert.rejects(api.descargarMedia(link, 'image'), { message: 'http_api.ycloud.com_302' });
});

test('ElevenLabs Scribe recibe multipart de audio en español y normaliza su respuesta', async () => {
  const { api, llamadas } = simular(Response.json({ text: '  ¿Cuánto sale pintar?\n' }), Response.json({ segments: [] }));
  const bytes = Buffer.from([1, 3, 5, 7]);
  assert.equal(await api.transcribir({ bytes, mime: 'audio/mpeg' }), '¿Cuánto sale pintar?');
  assert.equal(await api.transcribir({ bytes, mime: 'audio/ogg' }), '');
  const [{ url, req }, segunda] = llamadas;
  assert.equal(url, 'https://api.elevenlabs.io/v1/speech-to-text');
  assert.deepEqual(req.headers, { 'xi-api-key': env.ELEVENLABS_API_KEY });
  assert.equal(req.body.get('model_id'), 'scribe_v2');
  assert.equal(req.body.get('language_code'), 'spa');
  assert.equal(req.body.get('file').name, 'audio.mp3');
  assert.equal(req.body.get('file').type, 'audio/mpeg');
  assert.deepEqual(Buffer.from(await req.body.get('file').arrayBuffer()), bytes);
  assert.equal(segunda.req.body.get('file').name, 'audio.ogg');
});

test('ElevenLabs recibe TTS y la salida real de FFmpeg es Ogg Opus mono de 48 kHz', async () => {
  const mp3 = await ejecutar('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.2', '-ac', '2',
    '-codec:a', 'libmp3lame', '-f', 'mp3', 'pipe:1',
  ]);
  const { api, llamadas } = simular(new Response(mp3, { headers: { 'content-type': 'audio/mpeg' } }));
  const audio = await api.voz('Hola, soy Casa Lista');
  const report = await probarArchivo(audio);
  assert.equal(report.format.format_name, 'ogg');
  assert.deepEqual(report.streams, [{ codec_name: 'opus', sample_rate: '48000', channels: 1 }]);
  const [{ url, req }] = llamadas;
  assert.equal(url, 'https://api.elevenlabs.io/v1/text-to-speech/voz-ficticia?output_format=mp3_44100_128');
  assert.equal(req.headers['xi-api-key'], env.ELEVENLABS_API_KEY);
  assert.deepEqual(JSON.parse(req.body), { model_id: 'eleven_multilingual_v2', text: 'Hola, soy Casa Lista' });
});

test('ElevenLabs maneja errores de HTTP, cuerpo vacío y audio ilegible', async () => {
  const { api } = simular(new Response('detalle', { status: 401 }), new Response(null, { status: 204 }), new Response('no es MP3'));
  await assert.rejects(api.voz('Hola'), { message: 'http_api.elevenlabs.io_401' });
  await assert.rejects(api.voz('Hola'), /archivo_vacio/);
  await assert.rejects(api.voz('Hola'), /media_exit_/);
});

test('OpenAI genera con un canvas de proporción cercana y entrega JPG vertical exacto', async () => {
  const png = await generarFixturePng('color=c=gray:s=320x480');
  const { api, llamadas } = simular(Response.json({ data: [{ b64_json: png.toString('base64') }] }));
  const jpg = await api.imagen(pedido);
  const [{ url, req }] = llamadas;
  assert.equal(url, 'https://api.openai.com/v1/images/generations');
  assert.equal(req.headers.Authorization, `Bearer ${env.OPENAI_API_KEY}`);
  const params = JSON.parse(req.body);
  assert.equal(params.model, 'gpt-image-2.5-flare');
  assert.match(params.prompt, /Una pared gris/);
  const [w, h] = params.size.split('x').map(Number);
  assert.equal(w % 16, 0);
  assert.equal(h % 16, 0);
  assert.ok(w * h >= 655_360 && w * h <= 8_294_400);
  assert.ok(Math.abs(w / h - pedido.ancho_px / pedido.alto_px) < 0.02);
  const report = await probarArchivo(jpg);
  assert.deepEqual(report.streams, [{ codec_name: 'mjpeg', width: 1081, height: 1921 }]);
});

test('edición OpenAI adjunta los bytes originales al multipart y mantiene el resultado horizontal', async () => {
  const original = await generarFixturePng('color=c=blue:s=512x256');
  const { api, llamadas } = simular(Response.json({ data: [{ b64_json: original.toString('base64') }] }));
  const jpg = await api.imagen({ ...pedido, ancho_px: 2049, alto_px: 683 }, { bytes: original, mime: 'image/png' });
  const [{ url, req }] = llamadas;
  assert.equal(url, 'https://api.openai.com/v1/images/edits');
  assert.equal(req.headers['Content-Type'], undefined);
  const foto = req.body.get('image[]');
  assert.equal(foto.name, 'referencia.png');
  assert.equal(foto.type, 'image/png');
  assert.deepEqual(Buffer.from(await foto.arrayBuffer()), original);
  const [w, h] = req.body.get('size').split('x').map(Number);
  assert.ok(w / h <= 3 && w / h > 2.9);
  assert.deepEqual((await probarArchivo(jpg)).streams, [{ codec_name: 'mjpeg', width: 2049, height: 683 }]);
});

test('OpenAI recibe solo pedidos válidos y las respuestas sin imagen fallan de forma controlada', async () => {
  const { api, llamadas } = simular(Response.json({ data: [] }), new Response('{}', { headers: { 'content-length': '46000001' } }));
  for (const invalido of [null, {}, { ...pedido, ancho_px: 255 }, { ...pedido, ancho_px: '1081' }, { ...pedido, descripcion: '  ' }]) {
    await assert.rejects(api.imagen(invalido), /pedido_imagen_invalido/);
  }
  await assert.rejects(api.imagen(pedido, { bytes: Buffer.from('x'), mime: 'text/html' }), /referencia_invalida/);
  assert.equal(llamadas.length, 0);
  await assert.rejects(api.imagen(pedido), /imagen_invalida/);
  await assert.rejects(api.imagen(pedido), /archivo_grande/);
});

test('una imagen 4K de alta entropía conserva píxeles y entra en el máximo de 5 MB', async () => {
  const original = await generarFixturePng('color=c=gray:s=3840x2160,format=yuv444p,noise=alls=100:allf=u:all_seed=42');
  const jpg = await dimensionarImagen(original, 3840, 2160);
  assert.ok(jpg.length <= 5_000_000);
  assert.deepEqual((await probarArchivo(jpg)).streams, [{ codec_name: 'mjpeg', width: 3840, height: 2160 }]);
});

test('los límites de imagen validan la superficie y proporción además de cada lado', () => {
  assert.equal(medidasImagen({ ancho_px: 256, alto_px: 256 }), true);
  assert.equal(medidasImagen({ ancho_px: 3840, alto_px: 2160 }), true);
  assert.equal(medidasImagen({ ancho_px: 256, alto_px: 769 }), false);
  assert.equal(medidasImagen({ ancho_px: 3840, alto_px: 2161 }), false);
  assert.equal(medidasImagen({ ancho_px: 3841, alto_px: 2000 }), false);
});

test('YCloud envía texto e imagen por ID, con remitente propio y destinos E.164 o BSUID', async () => {
  const { api, llamadas } = simular(Response.json({ status: 'accepted' }), Response.json({ id: 'imagen-2026' }), Response.json({ status: 'accepted' }));
  await api.enviar({ to: cliente, from: '+15550109999' }, 'text', { texto: 'Hola' }, 'txt-1');
  const foto = Buffer.from([0xff, 0xd8, 0xff]);
  await api.enviar({ recipient: 'AR.1234567' }, 'image', { bytes: foto, caption: 'Original' }, 'img-1');
  assert.deepEqual(JSON.parse(llamadas[0].req.body), {
    from: numero, to: cliente, type: 'text', externalId: 'txt-1',
    filterUnsubscribed: true, filterBlocked: true, text: { body: 'Hola' },
  });
  const archivo = llamadas[1].req.body.get('file');
  assert.equal(archivo.name, 'casa-lista.jpg');
  assert.equal(archivo.type, 'image/jpeg');
  assert.deepEqual(Buffer.from(await archivo.arrayBuffer()), foto);
  assert.deepEqual(JSON.parse(llamadas[2].req.body), {
    from: numero, recipient: 'AR.1234567', type: 'image', externalId: 'img-1',
    filterUnsubscribed: true, filterBlocked: true, image: { id: 'imagen-2026', caption: 'Original' },
  });
});

test('YCloud no envía un mensaje si falla la subida o si el archivo supera sus límites', async () => {
  const { api, llamadas } = simular(Response.json({ id: '' }), new Response('{}', { status: 413 }));
  const image = { bytes: Buffer.alloc(1) };
  await assert.rejects(api.enviar({ to: 'mal' }, 'image', image, 'i1'), /destino_invalido/);
  await assert.rejects(api.enviar({ to: cliente }, 'document', image, 'i2'), /tipo_envio_invalido/);
  await assert.rejects(api.enviar({ to: cliente }, 'image', { bytes: Buffer.alloc(5_000_001) }, 'i3'), /media_fuera_de_limite/);
  await assert.rejects(api.enviar({ to: cliente }, 'audio', { bytes: Buffer.alloc(16_000_001) }, 'i4'), /media_fuera_de_limite/);
  await assert.rejects(api.enviar({ to: cliente }, 'image', image, 'i5'), /id_media_vacio/);
  await assert.rejects(api.enviar({ to: cliente }, 'image', image, 'i6'), { message: 'http_api.ycloud.com_413' });
  assert.equal(llamadas.length, 2);
  assert.ok(llamadas.every(({ url }) => url.endsWith('/upload')));
});

test('DeepSeek solicita JSON, preserva el historial y rechaza una respuesta que no sea JSON', async () => {
  const contenido = { accion: 'texto', respuesta: 'Decime cuánto mide la pared.' };
  const { api, llamadas } = simular(Response.json({ choices: [{ message: { content: JSON.stringify(contenido) } }] }), Response.json({ choices: [{ message: { content: 'no es JSON' } }] }));
  const historial = [{ role: 'user', content: 'Hola' }, { role: 'assistant', content: '¿Qué querés pintar?' }];
  assert.deepEqual(await api.chat(historial, 'Un frente'), contenido);
  const [{ url, req }] = llamadas;
  assert.equal(url, 'https://api.deepseek.com/chat/completions');
  assert.equal(req.headers.Authorization, `Bearer ${env.DEEPSEEK_API_KEY}`);
  const data = JSON.parse(req.body);
  assert.match(data.messages[0].content, /Casa Lista/);
  assert.deepEqual(data.messages.slice(1), [...historial, { role: 'user', content: 'Un frente' }]);
  assert.equal(data.response_format.type, 'json_object');
  await assert.rejects(api.chat([], 'Hola'), SyntaxError);
});
