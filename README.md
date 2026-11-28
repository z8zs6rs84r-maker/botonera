# Botonera

Pulsadores para juegos de preguntas en grupo. Un celular es el **administrador**: crea la sala, da inicio a cada ronda y suma o resta puntos. Los demás son **jugadores**: se unen escaneando un código QR y tienen un botón rojo gigante.

Es una página web que se puede instalar como app (PWA). Funciona en iPhone y Android, no cuesta nada y no hace falta pasar por las tiendas.

## Cómo se juega

1. **El administrador** abre la app y toca **Crear sala**. Elige el nombre, el tiempo para responder, el tiempo para tocar el botón, cuántos puntos vale una ronda y cuántos resta un error.
2. Aparece un **código QR** y un código de 4 letras. Los jugadores lo escanean con la cámara del celular (o entran a la página y escriben el código) y ponen su nombre.
3. Antes de cada ronda, el administrador puede cambiar **cuánto vale** y **cuánto tiempo hay para tocar**. Después hace la pregunta y toca **Iniciar ronda**: a todos se les prende el **botón rojo**.
4. Si nadie toca dentro del tiempo para tocar, la ronda termina.
5. El que toca primero ve su botón **verde** con una cuenta regresiva adentro. En la pantalla del administrador aparece su nombre y el mismo reloj.
6. Mientras responde, los demás todavía pueden tocar para **anotarse en la fila**. Cada uno ve su lugar en el botón (2°, 3°…) y el administrador ve la fila completa.
7. Cuando se acaba el tiempo (o cuando el administrador toca **Ya respondió**), el administrador puntúa:
   - **Correcto**: suma los puntos de la ronda y la ronda **termina**, aunque haya gente en la fila.
   - **Incorrecto**: resta y **pasa automáticamente al siguiente de la fila**, con el tiempo para responder completo. Si nadie más tocó, la ronda termina.
   - **Sin puntos**: igual que incorrecto, pero sin restar.
   - **Terminar ronda**: termina sin que responda nadie más.
   - Arriba y abajo de **Correcto** e **Incorrecto** hay botones **+5** y **−5** para cambiar los puntos de ese botón antes de tocarlo (solo para ese turno).

Una vez terminado el tiempo para responder ya no se puede tocar: solo entran en la fila los que tocaron mientras alguien respondía.

En la tabla de puntajes, el administrador puede tocar a un jugador para corregirle puntos a mano (de a 5) o quitarlo de la sala.

## ¿Cómo sabe quién tocó primero?

Gana **el que tocó primero en el tiempo real**, no el mensaje que llega primero por la red.

Para eso, el celular del administrador sincroniza su reloj con el de cada jugador: les manda un mensaje cada segundo y medio, y mide cuánto tarda en ir y volver. Cuando alguien toca, su celular manda el momento exacto del toque; el administrador lo pasa a su propio reloj y compara. Así no importa si un celular tiene peor señal o si su mensaje llegó más tarde.

El administrador espera un instante (entre 0,12 y 0,6 segundos, según la demora de la red de cada uno) a que lleguen los toques que vienen en camino antes de decidir. La fila se arma con el mismo criterio: en el orden real en que tocó cada uno.

Si alguien toca cuando el botón no está activo, queda bloqueado un segundo: no sirve tocar sin parar.

## Requisitos

- **Internet en todos los celulares** (WiFi o datos). Los celulares se encuentran a través de un servidor gratuito (PeerJS) y después se conectan directo entre ellos. Si todos están en el mismo WiFi, la conexión es más rápida.
- Un navegador actualizado: Safari en iPhone, o Chrome en Android.
- Mantener la app abierta en pantalla. La app intenta que la pantalla no se apague. Si un celular se bloquea, al volver se reconecta solo y conserva su puntaje.

**¿Por qué no Bluetooth?** Los navegadores no lo permiten para esto: Safari en iPhone no tiene Bluetooth web, y en Android el navegador puede conectarse a un aparato pero no crear una sala. Para usar Bluetooth haría falta una app nativa, y en iPhone eso implica la tienda de Apple (USD 99 por año).

## Publicarla gratis (para usarla desde los celulares)

La app tiene que estar en una dirección `https://`. Dos opciones gratuitas:

### Opción A: GitHub Pages (queda publicada para siempre)

1. Creá una cuenta en [github.com](https://github.com) si no tenés.
2. Tocá **New repository**, ponele de nombre `botonera`, marcalo como **Public** y crealo.
3. En el repositorio, tocá **uploading an existing file** y arrastrá **todo el contenido** de esta carpeta (`index.html`, `sw.js`, `manifest.webmanifest` y las carpetas `css`, `js` e `icons`). Tocá **Commit changes**.
4. Andá a **Settings → Pages**. En **Branch** elegí `main` y la carpeta `/ (root)`, y guardá.
5. En uno o dos minutos la app queda en `https://TU-USUARIO.github.io/botonera/`.

### Opción B: Netlify Drop (la más rápida)

1. Entrá a [app.netlify.com/drop](https://app.netlify.com/drop).
2. Arrastrá esta carpeta entera.
3. Te da una dirección al instante. Creá una cuenta gratis para que el sitio no se borre.

Si después cambiás algo, volvé a subir los archivos. Para que los celulares vean la versión nueva, subí el número de versión en `sw.js` (por ejemplo, de `botonera-v2` a `botonera-v3`).

## Instalarla como app

- **iPhone:** abrí la dirección en Safari → botón **Compartir** → **Agregar a inicio**.
- **Android:** abrí la dirección en Chrome → menú **⋮** → **Instalar app** (o el botón **Instalar como app** de la pantalla de inicio).

Los invitados no necesitan instalar nada: con escanear el QR alcanza.

## Probarla en la computadora

```bash
python3 -m http.server 8080
```

Abrí `http://localhost:8080` en varias pestañas: una como administrador y las otras como jugadores. En la pantalla del jugador, la barra espaciadora también toca el botón.

Pruebas automáticas de la lógica del juego (necesita Node.js):

```bash
npm test
```

## Archivos

| Archivo | Qué hace |
|---|---|
| `index.html` | La página. Carga PeerJS (conexión) y qrcode-generator (QR) desde jsDelivr. |
| `js/game.js` | Reglas del juego: rondas, quién ganó, la fila, los tiempos y los puntajes. Sin pantalla ni red. |
| `js/net.js` | Conexión entre celulares con WebRTC (PeerJS). |
| `js/clock.js` | Sincroniza el reloj de cada jugador con el del administrador. |
| `js/admin.js` | Pantalla del administrador. |
| `js/player.js` | Pantalla del jugador y el botón. |
| `js/home.js`, `js/app.js`, `js/util.js` | Inicio, navegación y utilidades (sonidos, QR, guardado). |
| `css/styles.css` | Diseño. |
| `sw.js`, `manifest.webmanifest`, `icons/` | Lo que permite instalarla como app. |
| `tests/game.test.js` | Pruebas de la lógica del juego. |
| `tools/make_icons.py` | Genera los íconos. |
