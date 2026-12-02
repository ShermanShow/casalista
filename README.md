# CasaLista

Cotizador online de trabajos de pintura para el AMBA (CABA y GBA). El cliente carga las medidas o sube fotos, ve al instante un rango de precio total (mano de obra + materiales), la lista de materiales con links a Mercado Libre, y pide la visita de un pintor de confianza por WhatsApp.

Versión publicada (artifact de Claude): https://claude.ai/artifact/P5zdeA2ZA7dyTL11y1i1wH

## Archivos

| Archivo | Qué es |
|---|---|
| `index.html` | Interfaz web del cotizador |
| `cotizador.js` | Tarifas, superficies y materiales compartidos entre la web y el bot |
| `hero.jpg` | Foto de fondo del banner |
| `interior.jpg`, `frente.jpg`, `rejas.jpg` | Fotos de las tarjetas "¿Qué hay que pintar?" |
| `m/*.jpg` | Fotos genéricas de los materiales |

Es una web estática: se puede subir tal cual a cualquier hosting (por ejemplo el VPS de Hostinger) sin compilar nada.

## Bot de WhatsApp

Los [workflows de n8n y la base del bot](bot/README.md) usan el mismo cotizador para atender por WhatsApp y por llamada. Incluyen notas de voz con ElevenLabs y generación de imágenes con OpenAI.

## Cómo funciona la cotización

1. **Tipo de trabajo:** interior, frente/exterior o rejas.
2. **Medidas**, de tres formas:
   - por ambiente (largo × ancho × alto, descontando puertas y ventanas),
   - m² directos,
   - estimados desde fotos (análisis con IA).
3. **Estado de las superficies** (se pueden marcar varios): fisuras, pared despareja (enduido), revoque roto, humedad. Revoque y humedad piden los m² afectados; si no se cargan se toma el 10% de la pared.
4. **Altura del frente:** planta baja (escalera), hasta 2 pisos (andamio, +20%) o 3 pisos o más (silleta).
5. **Resultado:** mano de obra con margen según la certeza de las medidas (±10% m² exactos, ±12% por ambiente, ±25% por foto), materiales aproximados, total, visita y reserva del 15%.

## Modelo de negocio

- El cliente ve el rango gratis.
- Paga una **visita** ($25.000) que se descuenta del trabajo si lo contrata.
- El pintor confirma el precio y el cliente paga la **reserva del 15%** de la mano de obra (menos la visita). Esa reserva es el ingreso de CasaLista.
- El saldo se arregla directo entre cliente y pintor.
- Los materiales los compra el cliente con links de afiliado de Mercado Libre.

## Configuración

Todo lo editable está en el objeto `CONFIG`, al principio de `cotizador.js`:

| Clave | Qué es | Estado |
|---|---|---|
| `whatsapp` | Número que recibe los pedidos (con código de país, sin +) | **Pendiente** |
| `mpVisita` | Link de pago de Mercado Pago para la visita | **Pendiente** |
| `webhookFoto` | URL de n8n que analiza las fotos fuera de Claude | **Pendiente** |
| `afiliados` | Links de afiliado de ML por nombre de producto | **Pendiente** (hoy van a la búsqueda de ML) |
| `tarifa` | Mano de obra $/m² por tipo de trabajo | Valores de referencia de mercado 2026 |
| `arreglo` | $/m² de fisuras, enduido, revoque y humedad | Valores de referencia de mercado 2026 |
| `silleta` | $/m² con silleta, mínimo, manos y rendimiento | Calibrado con un trabajo real (nov 2026) |
| `pintura`, `aux` | Productos, presentación, precio y rendimiento | Precios de ML relevados en nov 2026 |
| `visita`, `reserva`, `minimo` | Precio de visita, % de reserva, trabajo mínimo | Definidos |

### De dónde salen los precios de referencia

- Pintura interior: $4.500–$9.000/m² (PropData, oct–nov 2026). Se usa el punto medio.
- Cielorraso: $5.016–$12.497/m² (Home Solution, 2026).
- Frente: $5.000–$11.500/m² (Servidos, mediados de 2026).
- Revoque: $12.000–$28.000/m² (Servidos, oct 2026).
- Humedad (revoque hidrófugo): $9.000–$22.000/m² (Servidos, ago 2026).
- Silleta: $34.000/m² con hidrolavado y 3 manos de poliuretánica, calibrado con un lateral de ~48 m² que costó $1.700.000 de mano de obra.

Valores marcados como estimados y a revisar con los pintores: rejas ($8.000/m²), fisuras ($1.750/m²), recargo de andamio (20%), trabajo mínimo ($120.000) y mínimo con silleta ($850.000).

## Análisis de fotos

- **Dentro de Claude** (artifact): usa la capacidad `sample` con imágenes. Funciona solo para quien tiene la sesión de Claude iniciada.
- **En dominio propio:** `window.claude` no existe, así que hay que completar `CONFIG.webhookFoto` con un webhook de n8n que:
  1. reciba un `multipart/form-data` con los campos `foto1`, `foto2`, … (JPEG de hasta 1024 px),
  2. las pase a un modelo de visión con el mismo prompt que está en la constante `PROMPT` del código,
  3. devuelva el JSON con las claves `trabajo`, `trabajos`, `pisos`, `problemas`, `revoque_m2`, `humedad_m2`, `superficies`, `observaciones`, `m2_min`, `m2_max`, `cielo_m2` y `confianza`.

## Pendientes

- [ ] Cargar WhatsApp, link de Mercado Pago y links de afiliado de ML.
- [ ] Reemplazar las tarifas de referencia por las de los pintores de la cartera.
- [ ] Sumar latas de 4 y 10 L para que los trabajos chicos no salgan con materiales de más.
- [ ] Subir a casalista.com.ar en el VPS de Hostinger.
- [ ] Armar el webhook de n8n para el análisis de fotos.
- [ ] Ítem de mucheta / cornisa por metro lineal.
- [ ] Más adelante: otros oficios (plomería, electricidad).
