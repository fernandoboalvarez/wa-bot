# Bot de WhatsApp (Baileys) en Dokploy

Bot de WhatsApp con Baileys, preparado para Docker/Dokploy: reenvía los mensajes recibidos a un webhook y expone una API para enviar mensajes.

## Qué hace

- Recibe los mensajes de texto privados (ignora grupos, estados y canales) y los manda por `POST` (form-urlencoded: `numero`, `texto`) a `WEBHOOK_URL`.
- Si el webhook responde JSON con `respuesta`, la envía de vuelta por WhatsApp.
- Tiene una API HTTP:
  - `POST /enviar` con JSON `{ "numero": "521...", "mensaje": "..." }` (o `jid` en lugar de `numero`)
  - `GET /estado` para saber si está conectado
  - `GET /health` sin token, para el healthcheck del contenedor

## Mejoras respecto a la versión original (systemd)

| Versión original | Esta versión |
|---|---|
| URL del webhook y carpeta de sesión escritas en el código | Todo se configura con variables de entorno |
| El número se captura por teclado (TTY) | `PAIRING_NUMBER` en variables; el código de vinculación sale en los logs |
| API sin autenticación (era segura porque solo escuchaba en 127.0.0.1) | `API_TOKEN` obligatorio, porque ahora la API se expone por un dominio |
| Log en `debug` (deja llaves y números en el journal) | `LOG_LEVEL=warn` por defecto |
| Procesa solo `messages[0]` y también los mensajes de historial | Procesa todos los mensajes, pero solo los nuevos (`type === 'notify'`): no contesta el historial al vincular |
| Puede reenviar estados (`status@broadcast`) al webhook | Ignora estados, canales y difusiones |
| Llamada al webhook sin timeout | Timeout de 20 s, configurable |
| Si la sesión se cierra (logged out), el proceso queda vivo sin avisar | Lo reporta en los logs y en `/estado` (`sesionCerrada: true`) |
| — | Apagado limpio con SIGTERM, usuario sin privilegios en el contenedor y healthcheck |

Se mantiene **Baileys 7.0.0-rc14 fijo**, una versión probada en producción. Ya existe la 7.0.0 estable: se puede actualizar después.

## Variables de entorno

Las mismas que en `.env.example`:

| Variable | Requerida | Para qué |
|---|---|---|
| `BOT_NAME` | no | Nombre en logs |
| `PAIRING_NUMBER` | primera vez | Número a vincular, solo dígitos (MX: `521` + 10 dígitos) |
| `WEBHOOK_URL` | sí | Endpoint de CI4 que procesa los mensajes |
| `WEBHOOK_TOKEN` | no | Se manda como `Authorization: Bearer` al webhook |
| `ERROR_REPLY` | no | Respuesta si el webhook falla; vacío = no responder |
| `API_TOKEN` | **sí** | Protege `/enviar` y `/estado` (`openssl rand -hex 32`) |
| `LOG_LEVEL` | no | `silent`, `error`, `warn`, `info` o `debug` |
| `PORT` | no | 4000 por defecto |

## Despliegue en Dokploy

1. **Sube esta carpeta a un repo Git privado** (GitHub, Gitea, etc.). Nunca subas `.env` ni la carpeta `auth` (ya están en `.gitignore`).
2. En Dokploy: **Project → Create Service → Application**.
   - Provider: tu repo y rama.
   - Build Type: **Dockerfile**.
3. **Environment**: pega las variables de `.env.example` con tus valores.
4. **Volumes / Mounts** (lo más importante):
   - Tipo **Volume mount** (volumen con nombre, no bind mount).
   - Nombre: por ejemplo `wa-bot-nuevo-auth`.
   - Ruta en el contenedor: **`/app/auth`**.

   Sin este volumen, cada redeploy borra la sesión y hay que volver a vincular el número.
5. **Domains**: un subdominio (por ejemplo `wa-nuevo.tudominio.com`) → puerto del contenedor **4000**, con HTTPS (Let's Encrypt). Crea antes el registro DNS `A` apuntando a la IP del servidor Dokploy.
6. **Resources** (opcional): límite de memoria de unos 512 MB, igual que en systemd.
7. **Deploy**.

> Usa **una sola réplica**. Dos contenedores con la misma sesión se pelean la conexión con WhatsApp y pueden corromperla.

## Vincular el número nuevo

1. Con `PAIRING_NUMBER` configurado, despliega y abre los **Logs** de la aplicación en Dokploy.
2. Aparece algo como:
   ```
   ===================================
   🔑 CÓDIGO DE VINCULACIÓN [Bot Nuevo]: ABCD-1234
   ===================================
   ```
3. En el teléfono del número nuevo: **WhatsApp → Dispositivos vinculados → Vincular un dispositivo → Vincular con número de teléfono** y escribe el código.
4. El código dura poco. Si expira, el bot pide otro solo; si no aparece, reinicia la aplicación.
5. Cuando veas `✅ Conectado a WhatsApp`, la sesión queda guardada en el volumen.

Si prefieres QR, deja `PAIRING_NUMBER` vacío y el QR saldrá en los logs. Puede verse deformado en el visor web; el código de vinculación es más fácil.

**Para re-vincular** (si cerraste la sesión desde el teléfono): detén la app, borra el volumen o su contenido y vuelve a desplegar.

## Probar la API

```bash
TOKEN=tu_api_token
URL=https://wa-nuevo.tudominio.com

curl -s $URL/health
curl -s $URL/estado -H "Authorization: Bearer $TOKEN"
curl -s -X POST $URL/enviar \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"numero":"5212200000000","mensaje":"Prueba desde Dokploy"}'
```

## Llamarlo desde CI4

Antes era `http://127.0.0.1:4000/enviar` sin token. Ahora es el dominio y el header de autorización:

```php
$client = \Config\Services::curlrequest();
$res = $client->post('https://wa-nuevo.tudominio.com/enviar', [
    'headers' => ['Authorization' => 'Bearer ' . env('WA_NUEVO_TOKEN')],
    'json'    => ['numero' => $numero, 'mensaje' => $mensaje],
    'timeout' => 15,
    'http_errors' => false,
]);
```

## Probar en local (opcional)

```bash
cp .env.example .env    # y edita los valores
docker build -t wa-bot .
docker run --rm -it --env-file .env -p 4000:4000 -v wa-bot-auth:/app/auth wa-bot
```
