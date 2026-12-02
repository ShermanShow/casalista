# Bot de Casa Lista

El bot atiende consultas de pintura para CABA y GBA. Comparte con la web el cálculo de mano de obra y materiales, incluida la preparación de la superficie. El equipo confirma la disponibilidad, la visita y el precio final.

## Workflows

| Export de n8n | Webhook | Función |
| --- | --- | --- |
| [WhatsApp entrante](n8n/whatsapp.json) | `POST /webhook/casa-lista-whatsapp` | Reenvía el cuerpo original y la firma de YCloud. El servicio registra el mensaje y responde antes de procesar el turno. |
| [Cotizar por llamada](n8n/cotizar-llamada.json) | `POST /webhook/casa-lista-cotizar-llamada` | Recibe las medidas del agente de ElevenLabs y devuelve el estimado del cotizador. |

Los exports vienen inactivos. En ambos nodos HTTP Request, `http://casa-lista-bot:8788` representa la dirección privada del servicio desde n8n. Cambiá ese origen según el entorno. Si el servicio corre en otra máquina o contenedor, fijá `HOST` a la interfaz de la red privada. Los workflows usan n8n para recibir webhooks. La cola de mensajes, el procesamiento de voz y de imágenes y el cotizador viven en el servicio Node.

De NexBot WhatsApp Fase 5 se adaptaron la firma HMAC de YCloud, la deduplicación, la agrupación de mensajes, la memoria corta, las burbujas en orden, la pausa por respuesta manual de cinco minutos y el aviso de contingencia con tope de una hora por cliente. Casa Lista mantiene su propio número y su propia base.

## Chat y archivos

- Configurá YCloud para entregar `whatsapp.inbound_message.received`, `whatsapp.message.updated` y, si hay coexistencia con WhatsApp Business, `whatsapp.smb.message.echoes`. El servicio acepta eventos del número de Casa Lista configurado en E.164 y registra los estados fallidos de sus propios envíos. Usá un secreto distinto para su webhook.
- El chat usa DeepSeek. ElevenLabs Scribe transcribe los audios y la voz seleccionada genera respuestas OGG Opus. Las consultas recibidas por audio se pueden contestar con voz. En caso de fallo de síntesis, se responde por texto.
- Pedí una simulación con la descripción y el ancho y alto en píxeles, por ejemplo «Mostrame la fachada en gris claro, 1080 × 1350 px». Agregá una foto y pedí una variante si querés partir de esa fachada. El archivo admite desde 256 hasta 3840 px por lado, una relación de aspecto de hasta 3:1 y un máximo de 8.294.400 píxeles. FFmpeg ajusta con recorte centrado y FFprobe verifica ambos lados. El mensaje incluye el JPG original por un enlace válido durante 24 horas, porque la vista previa de WhatsApp puede recomprimirse. Las medidas físicas se usan para cotizar y la imagen se ofrece como simulación visual.
- Si el cliente pide hablar con alguien o coordinar una visita, la conversación queda en la lista del equipo y el bot deja de responderle hasta que se cierre la derivación. Consultá desde el equipo que corre el servicio con `node --env-file=.env.local bot/server.mjs --equipo`. Luego de atender en la bandeja de WhatsApp, cerrá con `node --env-file=.env.local bot/server.mjs --cerrar ID`. El comando de cierre deja cinco minutos de pausa.

## Llamadas con ElevenLabs

1. Creá el agente «Casa Lista» con saludo «Hola, soy el asistente virtual de Casa Lista. ¿En qué te puedo ayudar?» y español rioplatense. Usá la misma voz seleccionada para las notas de voz. Para obtener las instrucciones del agente ejecutá `node --input-type=module -e "import {promptLlamada} from './bot/casa-lista.mjs'; console.log(promptLlamada)"`.
2. Agregá la herramienta webhook `cotizar_casa_lista`. Descripción «Calcula un rango de pintura en pesos argentinos con medidas confirmadas. Lee la propiedad respuesta. Si hay un campo error, pedí ese dato». Método `POST`, cuerpo JSON y URL HTTPS del workflow de voz. Usá autenticación Bearer en ElevenLabs con el valor de `ELEVENLABS_TOOL_TOKEN`.
3. Configurá los parámetros del cuerpo según la tabla. El nodo devuelve `respuesta` para leer en voz alta, junto con los valores numéricos cuando hay una estimación.
4. En WhatsApp Manager verificá que el número pueda recibir llamadas. Con YCloud gestionando los mensajes, confirmá que puede enrutar las llamadas de ese número por SIP al trunk de ElevenLabs y probá la llamada con la misma línea. La importación nativa en ElevenLabs requiere un número libre de otro proveedor de mensajería. Si se elige esa modalidad con mensajería propia por la API de Meta, hay que adaptar el transporte del workflow y desactivar **Enable messaging** en ElevenLabs.

| Parámetro | Valores |
| --- | --- |
| `trabajo` | `interior`, `frente` o `rejas` |
| `estado` | `buen_estado` o `requiere_preparacion` |
| `m2` | Superficie neta a pintar, si ya se conoce |
| `ambiente` | Para interior por medidas. Objeto con `largo`, `ancho`, `alto` en metros, `puertas` y `ventanas` enteros, y `cielorraso` booleano |
| `frente` | Para exterior por medidas. Objeto con `ancho` y `alto` en metros y `aberturas` entero |
| `pisos` | Para todo frente: `1` planta baja, `2` hasta dos pisos, `3` tres pisos o más |
| `fisuras`, `enduido`, `revoque`, `humedad` | Booleanos opcionales. Con preparación se requiere alguno |
| `revoque_m2`, `humedad_m2` | Superficies afectadas. Si se omiten, el cotizador web aplica su estimación |
| `gama` | `economica`, `media` o `premium` |

Referencias de proveedores. [Llamadas nativas de WhatsApp](https://elevenlabs.io/docs/eleven-agents/whatsapp) · [Compatibilidad con otros proveedores](https://elevenlabs.io/docs/eleven-agents/whatsapp/troubleshooting) · [Trunk SIP](https://elevenlabs.io/docs/eleven-agents/phone-numbers/sip-trunking) · [Herramientas HTTP](https://elevenlabs.io/docs/eleven-agents/customization/tools/webhook-tools).

## Servicio y verificación

Requiere Node.js 24, FFmpeg con `libopus` y FFprobe. Copiá [`.env.example`](../.env.example) a `.env.local` para configurar las credenciales. Con imágenes habilitadas, `PUBLIC_BASE_URL` debe ser el origen HTTPS que expone `/descargas/` desde el servicio a los clientes. Serví la web estática con `index.html`, `cotizador.js` y sus imágenes. Corré el bot como servicio privado detrás de n8n y exponé sólo la ruta de descarga por HTTPS.

```sh
node --test "bot/*.test.mjs"
node --env-file=.env.local bot/server.mjs
```

Las pruebas usan SQLite local, proveedores simulados y FFmpeg y FFprobe reales. La prueba del formulario usa Edge en Windows cuando está disponible. En otros entornos podés indicar el ejecutable de Chromium con `CASA_LISTA_BROWSER_BIN`. Para ejecutar también los webhooks de extremo a extremo, definí `CASA_LISTA_N8N_BIN` con la ruta al archivo `node_modules/n8n/bin/n8n` de una instalación de n8n 2.x. La prueba importa copias de los dos exports en un directorio temporal y usa una instancia limitada a la red local de la máquina.

El bot guarda estado en `bot/.data/bot.sqlite`, o en `BOT_DB` si se configura, y corre como una sola instancia por base. Las conversaciones y claves de deduplicación se purgan a los siete días. El historial conserva hasta seis turnos y la referencia a una foto dura una hora. Si el servicio se interrumpe durante un turno, las entregas inciertas quedan registradas para revisión, sin reenviarse automáticamente. La activación requiere importar los workflows, asociar el número de Casa Lista y verificar chat, nota de voz, descarga de imagen y llamada con las cuentas del negocio.
