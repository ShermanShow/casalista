import { createHmac, timingSafeEqual } from 'node:crypto';

export const FALLBACK = 'Hola, ya vimos tu mensaje. Tuvimos un inconveniente técnico y en cuanto podamos te respondemos por acá. Gracias por la paciencia.';
export const PAUSA_MANUAL_MS = 5 * 60_000;
export const AGRUPACION_MS = 8_000;
export const PLAN_B_MS = 60 * 60_000;

export function identificarContacto(numero, id) {
  if (/^\+[1-9]\d{6,14}$/.test(numero || '')) {
    const clave = /^\+549\d{10}$/.test(numero) ? `+54${numero.slice(4)}` : numero;
    return { clave, destino: { to: numero } };
  }
  if (/^[A-Z]{2}\.[a-zA-Z0-9._-]{1,100}$/.test(id || '')) return { clave: id, destino: { recipient: id } };
  return null;
}

// Firma y separación de respuestas adaptadas del workflow NexBot WhatsApp Fase 5.
export function firmaValida(raw, header, secret, now = Date.now()) {
  const campos = new Map(String(header || '').split(',').map((part) => part.trim().split('=')));
  const timestamp = campos.get('t') || '';
  const signature = campos.get('s') || '';
  if (!secret || !/^\d{10}(?:\d{3})?$/.test(timestamp) || !/^[\da-f]{64}$/i.test(signature)) return false;
  const ms = Number(timestamp) * (timestamp.length === 10 ? 1000 : 1);
  if (Math.abs(now - ms) > 300_000) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

export function burbujas(value) {
  const max = 900;
  const bloques = String(value).replace(/\r\n/g, '\n').replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
    .replace(/__([^_\n]+)__/g, '_$1_').split(/\n\s*\n/).map((parte) => parte.trim());
  const partes = [];
  for (let texto of bloques.filter((parte) => /[^\s–—-]/.test(parte))) {
    while (texto.length > max) {
      let corte = Math.max(texto.lastIndexOf(' ', max), texto.lastIndexOf('\n', max));
      if (corte < max / 2) corte = max;
      if (/[\uD800-\uDBFF]/.test(texto[corte - 1])) corte--;
      partes.push(texto.slice(0, corte).trim());
      texto = texto.slice(corte).trim();
    }
    if (texto) partes.push(texto);
  }
  while (partes.length > 3) {
    let mejor = -1;
    let largo = max + 1;
    for (let i = 0; i < partes.length - 1; i++) {
      const n = partes[i].length + partes[i + 1].length + 2;
      if (n >= largo) continue;
      mejor = i;
      largo = n;
    }
    if (mejor < 0) break;
    partes.splice(mejor, 2, `${partes[mejor]}\n\n${partes[mejor + 1]}`);
  }
  return partes;
}
