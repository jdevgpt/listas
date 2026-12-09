# ListaCasa

Listas de la compra y tareas de casa compartidas, actualizadas en vivo entre varias personas.

- **Casas**: cada casa tiene un código (ej. `K9M-EGX`). Quien lo tenga se une sin registrarse.
- **Varias listas por casa**: de compra (con cantidad: "2 leche", "tomates x3") o de tareas.
- **En vivo**: lo que apunta o marca una persona aparece al instante en el móvil de la otra.
- **Fotos** en cualquier producto o tarea (se comprimen antes de subirse).
- **Sin cobertura**: puedes seguir apuntando y marcando; se envía solo al volver la conexión.
- Instalable desde Chrome, funciona sin conexión y avisa cuando hay versión nueva.

## Puesta en marcha (una sola vez)

1. Crea un proyecto gratis en [supabase.com](https://supabase.com).
2. **SQL Editor → New query**: pega todo `supabase/schema.sql` y pulsa **Run**.
3. **Authentication → Sign In / Providers**: activa **Allow anonymous sign-ins**.
4. **Project Settings → API** (o botón **Connect**): copia la **Project URL** y la clave **anon / publishable** en `config.js`.
5. Sube los cambios y activa **GitHub Pages** (Settings → Pages → rama `main`, carpeta `/`).

La clave anon es pública por diseño; la seguridad está en las reglas (RLS) del SQL: solo los miembros de una casa ven sus listas y fotos.

> El plan gratuito de Supabase pausa el proyecto si pasa 7 días sin ningún uso. Se reactiva desde el panel.

## Publicar una versión nueva

Sube el mismo número en `app.js` (`APP_VERSION`), `sw.js` (`VERSION`) y `version.json`. Las apps instaladas mostrarán "Hay una versión nueva".

