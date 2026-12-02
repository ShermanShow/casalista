import { spawn } from 'node:child_process';
import { promptChat } from './casa-lista.mjs';
import { identificarContacto } from './nexbot.mjs';

const LIMITE_IMAGEN = 5_000_000;
const LIMITE_AUDIO = 16_000_000;
const MIME_ENTRADA = {
  audio: new Set(['audio/ogg', 'application/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr', 'audio/wav']),
  image: new Set(['image/jpeg', 'image/png', 'image/webp']),
};

async function descartar(response) {
  await response.body?.cancel().catch(() => {});
}

export async function leerBytes(response, max) {
  if (Number(response.headers.get('content-length')) > max) {
    await descartar(response);
    throw new Error('archivo_grande');
  }
  if (!response.body) throw new Error('archivo_vacio');
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > max) throw new Error('archivo_grande');
    chunks.push(chunk);
  }
  if (!total) throw new Error('archivo_vacio');
  return Buffer.concat(chunks, total);
}

export function ejecutar(comando, argumentos, bytes) {
  return new Promise((resolve, reject) => {
    const child = spawn(comando, argumentos, { stdio: ['pipe', 'pipe', 'ignore'], timeout: 25_000, windowsHide: true });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`media_exit_${code}`)));
    child.stdin.on('error', () => {});
    child.stdin.end(bytes);
  });
}

export function medidasImagen(pedido) {
  const { ancho_px: w, alto_px: h } = pedido ?? {};
  return [w, h].every((n) => Number.isInteger(n) && n >= 256 && n <= 3840)
    && w * h <= 8_294_400 && Math.max(w / h, h / w) <= 3;
}

export async function dimensionarImagen(bytes, w, h, env = {}) {
  if (!medidasImagen({ ancho_px: w, alto_px: h })) throw new Error('medidas_invalidas');
  const convertir = (formato, calidad) => ejecutar(env.FFMPEG || 'ffmpeg', [
    '-v', 'error', '-f', 'image2pipe', '-i', 'pipe:0', '-vf',
    `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}:exact=1,setsar=1`,
    '-frames:v', '1', '-c:v', 'mjpeg', '-pix_fmt', formato, '-q:v', calidad, '-f', 'image2pipe', 'pipe:1',
  ], bytes);
  let imagen = await convertir('yuvj444p', '3');
  if (imagen.length > LIMITE_IMAGEN) imagen = await convertir('yuvj420p', '9');
  const size = await ejecutar(env.FFPROBE || 'ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=s=x:p=0', '-i', 'pipe:0'], imagen);
  if (size.toString().trim() !== `${w}x${h}` || imagen.length > LIMITE_IMAGEN) throw new Error('imagen_fuera_de_especificacion');
  return imagen;
}

function resolucionOpenAI(modelo, ancho, alto) {
  if (ancho === alto) return '1024x1024';
  if (!/^gpt-image-2(?:\.[56])?(?:-|$)/.test(modelo)) return ancho > alto ? '1536x1024' : '1024x1536';
  // Canvas de alrededor de 1 MP con el aspecto del pedido, dentro de las restricciones de la API.
  const proporcion = Math.max(ancho / alto, alto / ancho);
  const largo = Math.round(Math.sqrt(1_048_576 * proporcion) / 16) * 16;
  const corto = Math.max(Math.ceil(largo / 48), Math.round(largo / proporcion / 16)) * 16;
  return ancho > alto ? `${largo}x${corto}` : `${corto}x${largo}`;
}

export function proveedores(env, fetcher = fetch) {
  const ycloud = 'https://api.ycloud.com/v2/whatsapp';
  const eleven = 'https://api.elevenlabs.io/v1';
  const yheaders = { 'X-API-Key': env.YCLOUD_API_KEY };
  const eheaders = { 'xi-api-key': env.ELEVENLABS_API_KEY };
  const auth = (key) => ({ Authorization: `Bearer ${key}` });

  async function request(url, headers, body, timeout = 18_000) {
    const options = { headers: { ...headers }, signal: AbortSignal.timeout(timeout), redirect: 'error' };
    if (body !== undefined) {
      options.method = 'POST';
      options.body = body instanceof FormData ? body : JSON.stringify(body);
      if (!(body instanceof FormData)) options.headers['Content-Type'] = 'application/json';
    }
    const response = await fetcher(url, options);
    if (!response.ok) {
      await descartar(response);
      throw new Error(`http_${new URL(url).hostname}_${response.status}`);
    }
    return response;
  }

  async function subir(bytes, mime, name) {
    const limite = mime.startsWith('audio/') ? LIMITE_AUDIO : LIMITE_IMAGEN;
    if (!bytes?.byteLength || bytes.byteLength > limite) throw new Error('media_fuera_de_limite');
    const form = new FormData();
    form.set('file', new Blob([bytes], { type: mime }), name);
    const result = await (await request(`${ycloud}/media/${encodeURIComponent(env.WHATSAPP_NUMBER)}/upload`, yheaders, form)).json();
    if (typeof result.id !== 'string' || !result.id) throw new Error('id_media_vacio');
    return result.id;
  }

  return {
    async descargarMedia(link, tipo) {
      if (!['audio', 'image'].includes(tipo)) throw new Error('tipo_media_invalido');
      const url = URL.parse(link);
      if (!url || url.origin !== 'https://api.ycloud.com' || url.username || url.password || url.hash || !/^\/v2\/whatsapp\/media\/download\/\d+$/.test(url.pathname)) {
        throw new Error('origen_media_no_admitido');
      }
      const response = await request(url.href, yheaders);
      const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (!MIME_ENTRADA[tipo].has(mime)) {
        await descartar(response);
        throw new Error('formato_media_no_admitido');
      }
      return { bytes: await leerBytes(response, tipo === 'audio' ? LIMITE_AUDIO : LIMITE_IMAGEN), mime };
    },

    async transcribir({ bytes, mime }) {
      const ext = { 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr', 'audio/wav': 'wav' };
      const form = new FormData();
      form.set('file', new Blob([bytes], { type: mime }), `audio.${ext[mime] || 'ogg'}`);
      form.set('language_code', 'spa');
      form.set('model_id', 'scribe_v2');
      const result = await (await request(`${eleven}/speech-to-text`, eheaders, form, 40_000)).json();
      return typeof result.text === 'string' ? result.text.trim() : '';
    },

    async voz(texto) {
      const response = await request(`${eleven}/text-to-speech/${encodeURIComponent(env.ELEVENLABS_VOICE_ID)}?output_format=mp3_44100_128`, eheaders, {
        model_id: 'eleven_multilingual_v2', text: texto,
      });
      const mp3 = await leerBytes(response, 8_000_000);
      return ejecutar(env.FFMPEG || 'ffmpeg', ['-v', 'error', '-f', 'mp3', '-i', 'pipe:0', '-ac', '1', '-c:a', 'libopus', '-b:a', '32k', '-f', 'ogg', 'pipe:1'], mp3);
    },

    async chat(historial, texto) {
      const response = await request('https://api.deepseek.com/chat/completions', auth(env.DEEPSEEK_API_KEY), {
        model: env.DEEPSEEK_MODEL || 'deepseek-flash', thinking: { type: 'disabled' }, max_tokens: 950,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: promptChat }, ...historial, { role: 'user', content: texto }],
      });
      const output = (await response.json()).choices?.[0]?.message?.content;
      return JSON.parse(output || '{}');
    },

    async imagen(pedido, referencia) {
      if (!medidasImagen(pedido) || typeof pedido.descripcion !== 'string' || !pedido.descripcion.trim()) throw new Error('pedido_imagen_invalido');
      const { descripcion, ancho_px: w, alto_px: h } = pedido;
      const model = env.OPENAI_IMAGE_MODEL || 'gpt-image-2.5-flare';
      const params = {
        model, quality: 'medium', output_format: 'png', size: resolucionOpenAI(model, w, h),
        prompt: `Simulación visual de pintura para Casa Lista. Proporción final ${w}:${h}. Mantené el motivo centrado y con margen para un posible recorte. No escribas cotas ni texto. ${descripcion.trim().slice(0, 1200)}`,
      };
      const body = referencia ? new FormData() : params;
      if (referencia) {
        if (!MIME_ENTRADA.image.has(referencia.mime) || !referencia.bytes?.byteLength || referencia.bytes.byteLength > LIMITE_IMAGEN) {
          throw new Error('referencia_invalida');
        }
        for (const [key, value] of Object.entries(params)) body.set(key, value);
        body.set('image[]', new Blob([referencia.bytes], { type: referencia.mime }), `referencia.${referencia.mime.split('/')[1]}`);
      }
      const response = await request(`https://api.openai.com/v1/images/${referencia ? 'edits' : 'generations'}`, auth(env.OPENAI_API_KEY), body, 180_000);
      const result = JSON.parse((await leerBytes(response, 46_000_000)).toString('utf8'));
      const data = result.data?.[0]?.b64_json;
      if (typeof data !== 'string' || !data || data.length > 45_000_000) throw new Error('imagen_invalida');
      return dimensionarImagen(Buffer.from(data, 'base64'), w, h, env);
    },

    async enviar(destino, type, contenido, externalId) {
      const contacto = identificarContacto(destino?.to, destino?.recipient);
      if (!contacto) throw new Error('destino_invalido');
      const media = {
        audio: ['audio/ogg; codecs=opus', 'casa-lista.ogg'], image: ['image/jpeg', 'casa-lista.jpg'],
      };
      if (!['text', 'audio', 'image'].includes(type)) throw new Error('tipo_envio_invalido');
      const body = { from: env.WHATSAPP_NUMBER, ...contacto.destino, type, externalId, filterUnsubscribed: true, filterBlocked: true };
      if (type === 'text') body.text = { body: contenido.texto };
      else {
        const id = await subir(contenido.bytes, ...media[type]);
        body[type] = type === 'image' ? { id, caption: contenido.caption } : { id };
      }
      const response = await request(`${ycloud}/messages`, yheaders, body);
      await descartar(response);
    },
  };
}
