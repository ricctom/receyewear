// Conexión a Neon (Postgres serverless) + creación automática de tablas.
// Todo se crea/migra solo: no hay que correr ningún SQL a mano.
const { neon } = require('@neondatabase/serverless');
const SEED = require('./_seed');
const { PROMO } = require('./_promo');

const sql = neon(process.env.DATABASE_URL);

let ready = null;
function ensureTables() {
  if (ready) return ready;
  ready = (async () => {
    /* ---------- Usuarios y pedidos ---------- */
    await sql`CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      google_sub TEXT UNIQUE NOT NULL,
      email TEXT NOT NULL,
      name TEXT,
      picture TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    )`;
    // Datos de envío que quedan guardados en el usuario (se piden una sola vez).
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS dni_cuit TEXT`;
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS razon_social TEXT`;
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS telefono TEXT`;
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS direccion JSONB`;
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS faltante TEXT`;
    // Detalle de cómo quiere que se reemplace (prioridad, alcance y nota libre).
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS faltante_detalle JSONB`;

    await sql`CREATE TABLE IF NOT EXISTS orders (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id),
      items JSONB NOT NULL,
      total INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'nuevo',
      created_at TIMESTAMPTZ DEFAULT now()
    )`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS ship JSONB`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS faltante TEXT`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS usd_rate NUMERIC`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS nota TEXT`;
    // En qué paso está el pedido: nuevo -> pedido (a Martín) -> recibido ->
    // despachado. Reemplaza al viejo "status", que se conserva por las dudas.
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS etapa TEXT`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS recibido JSONB`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS supplier_move_id INTEGER`;
    // Cómo era el pedido antes de descontarle lo que no llegó: { items, total }.
    // Con esto, volver un paso atrás lo deja como el cliente lo había pedido.
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS pedido_original JSONB`;
    await sql`UPDATE orders SET etapa = CASE status
        WHEN 'preparando' THEN 'pedido'
        WHEN 'enviado' THEN 'despachado'
        WHEN 'entregado' THEN 'despachado'
        WHEN 'cancelado' THEN 'cancelado'
        ELSE 'nuevo' END
      WHERE etapa IS NULL`;
    await sql`ALTER TABLE orders ALTER COLUMN etapa SET DEFAULT 'nuevo'`;

    // Descuento aplicado por un cupón de campaña (0 si no hubo).
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS descuento INTEGER DEFAULT 0`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS voucher_id INTEGER`;

    /* ---------- Eventos: el embudo de la web ---------- */
    // Una fila por visitante y por paso. El índice único hace que cada persona
    // cuente UNA sola vez en cada paso, así el embudo son personas y no clicks.
    await sql`CREATE TABLE IF NOT EXISTS events (
      id SERIAL PRIMARY KEY,
      tipo TEXT NOT NULL,
      sid TEXT NOT NULL,
      user_id INTEGER,
      ref TEXT,
      meta JSONB,
      created_at TIMESTAMPTZ DEFAULT now()
    )`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS events_sid_tipo ON events (sid, tipo)`;
    await sql`CREATE INDEX IF NOT EXISTS events_tipo_fecha ON events (tipo, created_at)`;

    /* ---------- Carritos armados ---------- */
    // Una fila por navegador (el mismo sid del embudo). Se guarda mientras la
    // persona arma el carrito, así un pedido que no llegó a confirmarse no se
    // pierde: se ve en carritos.html y se puede pasar a pedido desde ahí.
    // estado: abierto | pedido | vaciado | descartado
    await sql`CREATE TABLE IF NOT EXISTS carts (
      sid TEXT PRIMARY KEY,
      user_id INTEGER,
      items JSONB NOT NULL DEFAULT '[]'::jsonb,
      total INTEGER NOT NULL DEFAULT 0,
      unidades INTEGER NOT NULL DEFAULT 0,
      estado TEXT NOT NULL DEFAULT 'abierto',
      order_id INTEGER,
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now()
    )`;
    await sql`CREATE INDEX IF NOT EXISTS carts_actualizado ON carts (updated_at DESC)`;

    /* ---------- Cupones de campaña ---------- */
    // Un cupón por usuario por campaña (lo garantiza el índice único de abajo).
    // "total" del pedido ya viene con el descuento restado; "descuento" queda
    // aparte para poder reportarlo.
    await sql`CREATE TABLE IF NOT EXISTS vouchers (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      codigo TEXT NOT NULL,
      monto INTEGER NOT NULL,
      minimo INTEGER NOT NULL,
      vence TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now(),
      used_at TIMESTAMPTZ,
      order_id INTEGER
    )`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS vouchers_user_codigo
      ON vouchers (user_id, codigo)`;
    // La campaña cierra para reclamarlo, pero al que ya se lo llevó le
    // estiramos la vigencia hasta PROMO.venceUso (fin de septiembre). Se
    // corrige la fecha de los cupones que se guardaron con la vieja. Es
    // idempotente: solo toca los que vencen antes y siguen sin usar.
    await sql`UPDATE vouchers SET vence = ${PROMO.venceUso.toISOString()}
       WHERE codigo = ${PROMO.codigo}
         AND used_at IS NULL
         AND vence < ${PROMO.venceUso.toISOString()}`;

    // Cobros del pedido (permite pagos parciales).
    await sql`CREATE TABLE IF NOT EXISTS order_payments (
      id SERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      fecha DATE NOT NULL DEFAULT CURRENT_DATE,
      monto INTEGER NOT NULL,
      medio TEXT,
      nota TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    )`;
    // Cómo pagó: en_blanco = va a factura. Si pagó en dólares, monto queda en
    // pesos (lo que descuenta del pedido) y usd/cotiz guardan lo que entregó.
    // factura_id = la factura que ya lo incluye.
    await sql`ALTER TABLE order_payments ADD COLUMN IF NOT EXISTS en_blanco BOOLEAN`;
    await sql`ALTER TABLE order_payments ADD COLUMN IF NOT EXISTS usd NUMERIC`;
    await sql`ALTER TABLE order_payments ADD COLUMN IF NOT EXISTS cotiz NUMERIC`;
    await sql`ALTER TABLE order_payments ADD COLUMN IF NOT EXISTS factura_id INTEGER`;
    // Facturado por fuera del panel (a mano en ARCA, antes de tener esto).
    await sql`ALTER TABLE order_payments ADD COLUMN IF NOT EXISTS facturado_aparte BOOLEAN DEFAULT false`;
    // Los cobros viejos (y los que carga consignación o el CRM sin decirlo) se
    // marcan solos según el medio. Después se pueden cambiar a mano.
    await sql`UPDATE order_payments
         SET en_blanco = (lower(COALESCE(medio, '')) ~ '^(transferencia|mercado ?pago|cheque|echeq)')
       WHERE en_blanco IS NULL`;

    // Facturas C y notas de crédito C emitidas en ARCA con el CUIT de Tomás.
    // estado: 'pendiente' (se mandó y no sabemos qué pasó), 'ok', 'rechazada'.
    await sql`CREATE TABLE IF NOT EXISTS facturas (
      id SERIAL PRIMARY KEY,
      order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
      tipo INTEGER NOT NULL,
      pto_vta INTEGER NOT NULL,
      numero INTEGER,
      fecha DATE NOT NULL DEFAULT CURRENT_DATE,
      total INTEGER NOT NULL,
      doc_tipo INTEGER NOT NULL,
      doc_nro TEXT,
      nombre TEXT,
      cond_iva INTEGER NOT NULL,
      cae TEXT,
      cae_vence DATE,
      estado TEXT NOT NULL DEFAULT 'pendiente',
      errores TEXT,
      anula_id INTEGER,
      homologacion BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT now()
    )`;
    // Factura hecha antes de cobrar (un monto del pedido, no cobros): lo que se
    // cobre en blanco después de ese pedido ya está cubierto por ella, hasta su total.
    await sql`ALTER TABLE facturas ADD COLUMN IF NOT EXISTS sin_cobro BOOLEAN DEFAULT false`;
    // Una factura de varios pedidos: la fila "madre" (order_id = el primero) es la
    // que va a ARCA por el total, con sus renglones (lineas) y cuánto le toca a cada
    // pedido (reparto). aplica = lo que cubre de SU pedido. Emitida, cada uno de los
    // otros pedidos recibe una fila "parte" (parte_de = la madre) por su monto, con
    // el mismo número y CAE, para que su cuenta sepa que ya está facturado.
    await sql`ALTER TABLE facturas ADD COLUMN IF NOT EXISTS lineas JSONB`;
    await sql`ALTER TABLE facturas ADD COLUMN IF NOT EXISTS reparto JSONB`;
    await sql`ALTER TABLE facturas ADD COLUMN IF NOT EXISTS aplica INTEGER`;
    await sql`ALTER TABLE facturas ADD COLUMN IF NOT EXISTS parte_de INTEGER`;
    // Nota de crédito por una parte de una factura (garantía): asociada_id = la
    // factura. No la anula (eso es anula_id): le descuenta ese monto.
    await sql`ALTER TABLE facturas ADD COLUMN IF NOT EXISTS asociada_id INTEGER`;
    // Garantía: un "cobro" que no es plata, sino lo que se le descuenta al cliente
    // por un anteojo fallado. Baja lo que debe, pero no cuenta como ingreso.
    // Si se le hizo nota de crédito en ARCA, factura_id = esa nota.
    await sql`ALTER TABLE order_payments ADD COLUMN IF NOT EXISTS garantia BOOLEAN DEFAULT false`;
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS cond_iva INTEGER`;

    /* ---------- Configuración (dólar, etc.) ---------- */
    await sql`CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TIMESTAMPTZ DEFAULT now()
    )`;

    /* ---------- CRM de clientes ---------- */
    await sql`CREATE TABLE IF NOT EXISTS crm_clients (
      id SERIAL PRIMARY KEY,
      nombre TEXT NOT NULL,
      zona TEXT,
      estado TEXT DEFAULT 'tibio',
      telefono TEXT,
      email TEXT,
      ultimo_contacto DATE,
      resumen TEXT,
      proxima_accion TEXT,
      fecha_accion DATE,
      comprado BIGINT DEFAULT 0,
      pendiente BIGINT DEFAULT 0,
      archivado BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now()
    )`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS crm_clients_nombre_uk ON crm_clients (lower(nombre))`;
    await sql`CREATE TABLE IF NOT EXISTS crm_events (
      id SERIAL PRIMARY KEY,
      client_id INTEGER NOT NULL REFERENCES crm_clients(id) ON DELETE CASCADE,
      fecha DATE NOT NULL DEFAULT CURRENT_DATE,
      texto TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    )`;

    /* ---------- Difusiones de WhatsApp ---------- */
    // Una fila por difusión mandada, y por cada cliente qué le mando después:
    // accion = 'vio' (le pregunto si lo pudo ver) | 'reenvio' (se lo mando de
    // vuelta porque no me tiene agendado) | 'personal' (otra cosa) | 'nada'.
    await sql`CREATE TABLE IF NOT EXISTS difusiones (
      id SERIAL PRIMARY KEY,
      fecha DATE NOT NULL DEFAULT CURRENT_DATE,
      mensaje TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    )`;
    await sql`CREATE TABLE IF NOT EXISTS difusion_clientes (
      difusion_id INTEGER NOT NULL REFERENCES difusiones(id) ON DELETE CASCADE,
      client_id INTEGER NOT NULL REFERENCES crm_clients(id) ON DELETE CASCADE,
      accion TEXT,
      destacado BOOLEAN NOT NULL DEFAULT false,
      updated_at TIMESTAMPTZ DEFAULT now(),
      PRIMARY KEY (difusion_id, client_id)
    )`;

    /* ---------- Proveedores ---------- */
    await sql`CREATE TABLE IF NOT EXISTS suppliers (
      id SERIAL PRIMARY KEY,
      nombre TEXT NOT NULL,
      email TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    )`;
    // Link de invitación: el primero que entre con Google por ese link queda
    // registrado como el proveedor y el token se quema.
    await sql`ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS invite_token TEXT`;
    await sql`ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ`;
    // Cada proveedor lleva su cuenta en su moneda: Martín en dólares,
    // los locales en pesos. Por eso los montos dejan de llamarse "usd".
    await sql`ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS moneda TEXT DEFAULT 'USD'`;
    await sql`UPDATE suppliers SET moneda = 'USD' WHERE moneda IS NULL`;
    await sql`CREATE TABLE IF NOT EXISTS supplier_prices (
      id SERIAL PRIMARY KEY,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
      articulo TEXT NOT NULL,
      precio_usd NUMERIC NOT NULL DEFAULT 0,
      activo BOOLEAN DEFAULT true
    )`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS supplier_prices_uk
      ON supplier_prices (supplier_id, upper(articulo))`;
    await sql`ALTER TABLE supplier_prices ADD COLUMN IF NOT EXISTS precio NUMERIC`;
    await sql`UPDATE supplier_prices SET precio = precio_usd WHERE precio IS NULL`;
    await sql`CREATE TABLE IF NOT EXISTS supplier_moves (
      id SERIAL PRIMARY KEY,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
      fecha DATE NOT NULL DEFAULT CURRENT_DATE,
      tipo TEXT NOT NULL,
      monto_usd NUMERIC NOT NULL,
      detalle TEXT,
      items JSONB DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ DEFAULT now()
    )`;
    // Qué pedido de la web generó este movimiento (si vino de uno).
    await sql`ALTER TABLE supplier_moves ADD COLUMN IF NOT EXISTS order_id INTEGER`;
    await sql`ALTER TABLE supplier_moves ADD COLUMN IF NOT EXISTS monto NUMERIC`;
    await sql`UPDATE supplier_moves SET monto = monto_usd WHERE monto IS NULL`;
    await sql`CREATE TABLE IF NOT EXISTS supplier_consign (
      id SERIAL PRIMARY KEY,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
      fecha DATE NOT NULL DEFAULT CURRENT_DATE,
      articulo TEXT NOT NULL,
      cantidad INTEGER NOT NULL,
      precio_usd NUMERIC NOT NULL DEFAULT 0,
      nota TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    )`;
    await sql`ALTER TABLE supplier_consign ADD COLUMN IF NOT EXISTS precio NUMERIC`;
    await sql`UPDATE supplier_consign SET precio = precio_usd WHERE precio IS NULL`;

    // Ventas de la mercadería en consignación (consignacion.html). Cada venta
    // baja el stock y suma a la deuda, pero queda "privado": Tomás lo ve en su
    // cuenta y el proveedor no, hasta que se la rinde.
    await sql`ALTER TABLE supplier_moves ADD COLUMN IF NOT EXISTS privado BOOLEAN DEFAULT false`;
    await sql`ALTER TABLE supplier_moves ADD COLUMN IF NOT EXISTS sale_id INTEGER`;
    await sql`ALTER TABLE supplier_consign ADD COLUMN IF NOT EXISTS privado BOOLEAN DEFAULT false`;
    await sql`ALTER TABLE supplier_consign ADD COLUMN IF NOT EXISTS sale_id INTEGER`;
    await sql`CREATE TABLE IF NOT EXISTS consign_sales (
      id SERIAL PRIMARY KEY,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
      fecha DATE NOT NULL DEFAULT CURRENT_DATE,
      user_id INTEGER REFERENCES users(id),
      email TEXT,
      cliente TEXT,
      items JSONB NOT NULL DEFAULT '[]'::jsonb,
      total_venta INTEGER NOT NULL DEFAULT 0,
      costo NUMERIC NOT NULL DEFAULT 0,
      order_id INTEGER,
      move_id INTEGER,
      rendida_at TIMESTAMPTZ,
      nota TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    )`;
    // Cuándo se le pagó al proveedor y con qué movimiento de pago. Quedaron de
    // cuando un pago se ataba a ventas elegidas a mano: hoy los pagos van a
    // cuenta y qué venta está saldada se calcula con el total pagado, de la más
    // vieja a la más nueva (api/consignacion.js, repartir). No se leen más.
    await sql`ALTER TABLE consign_sales ADD COLUMN IF NOT EXISTS pagada_at TIMESTAMPTZ`;
    await sql`ALTER TABLE consign_sales ADD COLUMN IF NOT EXISTS pago_move_id INTEGER`;

    // La consignación lleva su propia cuenta, separada de la cuenta corriente.
    // Lo que se le paga por lo vendido de consignación va acá.
    await sql`CREATE TABLE IF NOT EXISTS consign_payments (
      id SERIAL PRIMARY KEY,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
      fecha DATE NOT NULL DEFAULT CURRENT_DATE,
      monto NUMERIC NOT NULL,
      nota TEXT,
      move_id INTEGER,
      created_at TIMESTAMPTZ DEFAULT now()
    )`;
    await sql`ALTER TABLE consign_sales ADD COLUMN IF NOT EXISTS pago_id INTEGER`;
    // Lo que pagó el cliente cuando la venta no tiene pedido (sin mail):
    // [{ monto, medio }]. Con pedido, los cobros van a order_payments.
    await sql`ALTER TABLE consign_sales ADD COLUMN IF NOT EXISTS cobros JSONB`;

    // Giras: cada salida a vender (la semana en la ruta 9, un día en La Plata…).
    // Las ventas de consignación se enganchan solas por fecha y a la gira se le
    // cargan los gastos del viaje, para ver cuánto quedó limpio.
    await sql`CREATE TABLE IF NOT EXISTS giras (
      id SERIAL PRIMARY KEY,
      nombre TEXT NOT NULL,
      desde DATE NOT NULL,
      hasta DATE,
      nota TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    )`;
    await sql`CREATE TABLE IF NOT EXISTS gira_gastos (
      id SERIAL PRIMARY KEY,
      gira_id INTEGER NOT NULL REFERENCES giras(id) ON DELETE CASCADE,
      fecha DATE NOT NULL DEFAULT CURRENT_DATE,
      concepto TEXT NOT NULL,
      monto INTEGER NOT NULL,
      medio TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    )`;
    await sql`ALTER TABLE consign_sales ADD COLUMN IF NOT EXISTS gira_id INTEGER`;
    // Un pedido común (sin consignación) también puede ser de una gira, a mano.
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS gira_id INTEGER`;
    // El dólar MEP de cada día a las 11, para la banda de precios de la web (ver _dolar.js).
    await sql`CREATE TABLE IF NOT EXISTS dolar_mep (
      fecha DATE PRIMARY KEY,
      valor NUMERIC NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    )`;
    // Mercadería de consignación que tapó lo que no llegó de un pedido de la
    // web ("Vino distinto" en Pedidos): el pedido queda entero para el cliente,
    // a Martín no se le suma a la cuenta corriente y se le debe por consignación.
    await sql`ALTER TABLE consign_sales ADD COLUMN IF NOT EXISTS repone_order INTEGER`;
    // Arreglo de la primera versión, que cargaba las ventas de consignación y
    // sus pagos en la cuenta corriente: los pagos se pasan a consign_payments y
    // todo eso sale de supplier_moves. Si ya no queda nada para mover, no hace nada.
    await sql`INSERT INTO consign_payments (supplier_id, fecha, monto, nota, move_id)
      SELECT m.supplier_id, m.fecha, -m.monto, m.detalle, m.id FROM supplier_moves m
       WHERE m.id IN (SELECT pago_move_id FROM consign_sales WHERE pago_move_id IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM consign_payments p WHERE p.move_id = m.id)`;
    await sql`UPDATE consign_sales v SET pago_id = p.id FROM consign_payments p
      WHERE p.move_id = v.pago_move_id AND v.pago_id IS NULL`;
    await sql`UPDATE orders SET supplier_move_id = NULL
      WHERE supplier_move_id IN (SELECT id FROM supplier_moves WHERE sale_id IS NOT NULL)`;
    await sql`DELETE FROM supplier_moves WHERE sale_id IS NOT NULL
      OR id IN (SELECT pago_move_id FROM consign_sales WHERE pago_move_id IS NOT NULL)`;
    await sql`UPDATE consign_sales SET move_id = NULL, pago_move_id = NULL
      WHERE move_id IS NOT NULL OR pago_move_id IS NOT NULL`;
    // Qué artículo del proveedor corresponde a cada línea de la web.
    await sql`CREATE TABLE IF NOT EXISTS cost_map (
      id SERIAL PRIMARY KEY,
      patron TEXT NOT NULL UNIQUE,
      articulo TEXT NOT NULL,
      factor INTEGER NOT NULL DEFAULT 1
    )`;
    await sql`ALTER TABLE cost_map ADD COLUMN IF NOT EXISTS ignorar BOOLEAN DEFAULT false`;
    await sql`ALTER TABLE cost_map ADD COLUMN IF NOT EXISTS costo_ars NUMERIC DEFAULT 0`;
    // Cada línea del catálogo pertenece a un proveedor.
    await sql`ALTER TABLE cost_map ADD COLUMN IF NOT EXISTS supplier_id INTEGER`;

    await seedProveedores();

    // La carga inicial de datos no es crítica: si algo falla, las tablas ya
    // están creadas y la tienda sigue andando. Se reintenta en el próximo
    // arranque en frío mientras las tablas sigan vacías.
    try {
      await seedOnce();
    } catch (e) {
      console.error('No se pudo cargar la migración inicial:', (e && e.message) || e);
    }
    try {
      await seedConsignVendida();
    } catch (e) {
      console.error('No se pudo cargar la consignación vendida de la planilla:', (e && e.message) || e);
    }
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

// Deja creados los tres proveedores con su moneda y le pone dueño a cada
// línea del catálogo. Es idempotente: se puede correr todas las veces.
async function seedProveedores() {
  const nombres = await sql`SELECT id, nombre FROM suppliers`;
  if (!nombres.length) return;                     // todavía no corrió el seed inicial
  const buscar = (n) => nombres.find((x) => x.nombre.toLowerCase().startsWith(n));

  const martin = buscar('mart');
  if (martin) await sql`UPDATE suppliers SET moneda = 'USD' WHERE id = ${martin.id}`;

  // Fernando (franelas y estuches) y Juan (líquidos), los dos en pesos.
  for (const nombre of ['Fernando', 'Juan']) {
    if (!buscar(nombre.toLowerCase())) {
      await sql`INSERT INTO suppliers (nombre, moneda) VALUES (${nombre}, 'ARS')`;
    }
  }
  const todos = await sql`SELECT id, nombre FROM suppliers`;
  const idDe = (n) => {
    const p = todos.find((x) => x.nombre.toLowerCase().startsWith(n));
    return p ? p.id : null;
  };
  const idMartin = idDe('mart'), idFer = idDe('fernando'), idJuan = idDe('juan');

  // Lo que ya estaba mapeado sin dueño era todo de Martín.
  if (idMartin) {
    await sql`UPDATE cost_map SET supplier_id = ${idMartin}
      WHERE supplier_id IS NULL AND NOT COALESCE(ignorar, false)`;
  }

  // Franelas: el único costo que sabemos de Fernando.
  if (idFer) {
    await sql`INSERT INTO supplier_prices (supplier_id, articulo, precio_usd, precio)
      VALUES (${idFer}, 'FRANELAS PERSONALIZADAS', 199, 199)
      ON CONFLICT (supplier_id, upper(articulo)) DO NOTHING`;
    await sql`INSERT INTO cost_map (patron, articulo, factor, supplier_id)
      VALUES ('franelas personalizadas pack x100', 'FRANELAS PERSONALIZADAS', 100, ${idFer})
      ON CONFLICT (patron) DO UPDATE SET articulo = 'FRANELAS PERSONALIZADAS',
        factor = 100, supplier_id = ${idFer}, ignorar = false`;
    // Los estuches también son de él; el costo lo carga Tomás.
    await sql`INSERT INTO cost_map (patron, articulo, factor, supplier_id)
      VALUES ('estuche plastico personalizado pack x100', 'ESTUCHE PERSONALIZADO', 100, ${idFer})
      ON CONFLICT (patron) DO NOTHING`;
  }
  // El limpia cristales son los líquidos de Juan.
  if (idJuan) {
    await sql`INSERT INTO cost_map (patron, articulo, factor, supplier_id)
      VALUES ('limpia cristales personalizados pack x100', 'LIMPIA CRISTALES', 100, ${idJuan})
      ON CONFLICT (patron) DO NOTHING`;
    // Pack de 150 (1,5 paquetes).
    await sql`INSERT INTO cost_map (patron, articulo, factor, supplier_id)
      VALUES ('limpia cristales personalizados pack x150', 'LIMPIA CRISTALES', 150, ${idJuan})
      ON CONFLICT (patron) DO NOTHING`;
  }
}

// Carga inicial: solo corre si las tablas están vacías. Se hace de a bloques
// (una sola consulta por tabla) para que el primer arranque no se demore.
async function seedOnce() {
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM suppliers`;
  if (!n) {
    const [prov] = await sql`INSERT INTO suppliers (nombre, email, moneda) VALUES ('Martín', NULL, 'USD') RETURNING id`;
    const sid = prov.id;

    const precios = SEED.PRECIOS.map(([articulo, precio_usd]) => ({ articulo, precio_usd }));
    await sql`
      INSERT INTO supplier_prices (supplier_id, articulo, precio_usd, precio)
      SELECT ${sid}, articulo, precio_usd, precio_usd
      FROM jsonb_to_recordset(${JSON.stringify(precios)}::jsonb) AS x(articulo text, precio_usd numeric)
      ON CONFLICT DO NOTHING`;

    const movs = SEED.MOVIMIENTOS.map((m) => ({
      fecha: m.fecha, tipo: m.tipo, monto_usd: m.monto,
      detalle: m.detalle || 'Migrado de la planilla',
      items: (m.items || []).map(([articulo, cantidad, precio_usd]) => ({ articulo, cantidad, precio_usd })),
    }));
    await sql`
      INSERT INTO supplier_moves (supplier_id, fecha, tipo, monto_usd, monto, detalle, items)
      SELECT ${sid}, fecha, tipo, monto_usd, monto_usd, detalle, items
      FROM jsonb_to_recordset(${JSON.stringify(movs)}::jsonb)
        AS x(fecha date, tipo text, monto_usd numeric, detalle text, items jsonb)`;

    const cons = SEED.CONSIGNACION.map(([fecha, articulo, cantidad, precio_usd, nota]) =>
      ({ fecha, articulo, cantidad, precio_usd, nota: nota || null }));
    await sql`
      INSERT INTO supplier_consign (supplier_id, fecha, articulo, cantidad, precio_usd, precio, nota)
      SELECT ${sid}, fecha, articulo, cantidad, precio_usd, precio_usd, nota
      FROM jsonb_to_recordset(${JSON.stringify(cons)}::jsonb)
        AS x(fecha date, articulo text, cantidad int, precio_usd numeric, nota text)`;
  }

  const [{ n: nc }] = await sql`SELECT count(*)::int AS n FROM cost_map`;
  if (!nc) {
    const costos = SEED.COSTOS.map(([patron, articulo, factor]) => ({ patron, articulo, factor }));
    await sql`
      INSERT INTO cost_map (patron, articulo, factor)
      SELECT patron, articulo, factor
      FROM jsonb_to_recordset(${JSON.stringify(costos)}::jsonb) AS x(patron text, articulo text, factor int)
      ON CONFLICT (patron) DO NOTHING`;
  }

  // Clientes migrados del artefacto "REC CRM" (130 fichas con su historial).
  const [{ n: ncrm }] = await sql`SELECT count(*)::int AS n FROM crm_clients`;
  if (!ncrm) {
    const CLIENTES = require('./_seed_crm');
    await sql`
      INSERT INTO crm_clients (nombre, zona, estado, ultimo_contacto, resumen,
                               proxima_accion, fecha_accion, comprado, pendiente)
      SELECT nombre, zona, estado, ultimo_contacto, resumen, proxima_accion, fecha_accion,
             COALESCE(comprado, 0), COALESCE(pendiente, 0)
      FROM jsonb_to_recordset(${JSON.stringify(CLIENTES)}::jsonb)
        AS x(nombre text, zona text, estado text, ultimo_contacto date, resumen text,
             proxima_accion text, fecha_accion date, comprado bigint, pendiente bigint)
      ON CONFLICT (lower(nombre)) DO NOTHING`;

    const eventos = CLIENTES.flatMap((c) =>
      (c.eventos || []).map((e) => ({ nombre: c.nombre, fecha: e.fecha, texto: e.texto })));
    await sql`
      INSERT INTO crm_events (client_id, fecha, texto)
      SELECT c.id, COALESCE(e.fecha, CURRENT_DATE), e.texto
      FROM jsonb_to_recordset(${JSON.stringify(eventos)}::jsonb) AS e(nombre text, fecha date, texto text)
      JOIN crm_clients c ON lower(c.nombre) = lower(e.nombre)`;
  }
}

// Lo vendido de la consignación que figuraba en la pestaña oculta de la
// planilla. Corre UNA sola vez en la vida: queda marcado en settings, así que
// si Tomás después borra alguna de estas ventas no vuelve a aparecer.
async function seedConsignVendida() {
  const [martin] = await sql`SELECT id FROM suppliers WHERE lower(nombre) LIKE 'mart%' ORDER BY id LIMIT 1`;
  if (!martin) return;                              // todavía no corrió el seed inicial
  // Se toma la marca ANTES de cargar: dos arranques a la vez no la duplican.
  const tomada = await sql`INSERT INTO settings (key, value, updated_at)
    VALUES ('seed_consign_vendida', ${new Date().toISOString()}, now())
    ON CONFLICT (key) DO NOTHING RETURNING key`;
  if (!tomada.length) return;
  try {
    for (const v of SEED.CONSIGN_VENDIDA) {
      const items = v.items.map(([articulo, cantidad, costo]) => ({ articulo, cantidad, precio: 0, costo }));
      const costo = Math.round(items.reduce((a, it) => a + it.costo * it.cantidad, 0) * 100) / 100;
      const [venta] = await sql`
        INSERT INTO consign_sales (supplier_id, fecha, items, total_venta, costo, nota)
        VALUES (${martin.id}, ${v.fecha}, ${JSON.stringify(items)}::jsonb, 0, ${costo},
                'De la planilla (pestaña oculta)')
        RETURNING id`;
      // Baja el stock. La deuda queda en la venta misma (cuenta de consignación),
      // no en la cuenta corriente.
      for (const it of items) {
        await sql`INSERT INTO supplier_consign (supplier_id, fecha, articulo, cantidad, precio_usd, precio, nota, privado, sale_id)
          VALUES (${martin.id}, ${v.fecha}, ${it.articulo}, ${-it.cantidad}, ${it.costo}, ${it.costo},
                  'Vendido (planilla)', true, ${venta.id})`;
      }
    }
  } catch (e) {
    // Si se cortó a la mitad se borra lo que llegó a entrar y se suelta la
    // marca, así el próximo arranque la carga entera de nuevo.
    try {
      const nota = 'De la planilla (pestaña oculta)';
      await sql`DELETE FROM supplier_consign WHERE sale_id IN (SELECT id FROM consign_sales WHERE nota = ${nota})`;
      await sql`DELETE FROM supplier_moves WHERE sale_id IN (SELECT id FROM consign_sales WHERE nota = ${nota})`;
      await sql`DELETE FROM consign_sales WHERE nota = ${nota}`;
      await sql`DELETE FROM settings WHERE key = 'seed_consign_vendida'`;
    } catch { /* si tampoco se puede limpiar, queda el error original */ }
    throw e;
  }
}

/* ---------- Helpers compartidos ---------- */

// "Metal Receta Diseño (MS18)" -> { linea:'Metal Receta Diseño', modelo:'MS18' }
function splitNombre(name) {
  const s = String(name || '').trim();
  const m = s.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
  if (m) return { linea: m[1].trim() || 'Sin línea', modelo: m[2].trim() };
  return { linea: s || 'Sin línea', modelo: '' };
}

// ¿Ese medio de pago va en blanco (a factura)? Lo que entra al banco, sí;
// el efectivo y los dólares, no. Cada cobro se puede cambiar a mano.
const enBlancoPorMedio = (medio) => /^(transferencia|mercado ?pago|cheque|echeq)/i.test(String(medio || '').trim());

// Normaliza para comparar líneas: minúsculas, sin acentos, sin espacios de más.
function norm(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

async function getSettings() {
  const rows = await sql`SELECT key, value FROM settings`;
  const out = {};
  rows.forEach((r) => { out[r.key] = r.value; });
  return out;
}

async function setSetting(key, value) {
  await sql`INSERT INTO settings (key, value, updated_at) VALUES (${key}, ${value == null ? null : String(value)}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

// Cotización efectiva: si hay un valor cargado a mano, gana. Si no, el blue
// (cacheado 6 horas para no pegarle a la API en cada request).
async function usdRate() {
  const s = await getSettings();
  if (s.usd_manual && Number(s.usd_manual) > 0) {
    return { valor: Number(s.usd_manual), fuente: 'manual', fecha: s.usd_manual_at || null };
  }
  const cacheOk = s.usd_auto && s.usd_auto_at &&
    (Date.now() - new Date(s.usd_auto_at).getTime()) < 6 * 60 * 60 * 1000;
  if (cacheOk) return { valor: Number(s.usd_auto), fuente: 'blue', fecha: s.usd_auto_at };
  try {
    const r = await fetch('https://dolarapi.com/v1/dolares/blue');
    const d = await r.json();
    const valor = Number(d && d.venta);
    if (valor > 0) {
      const at = new Date().toISOString();
      await setSetting('usd_auto', valor);
      await setSetting('usd_auto_at', at);
      return { valor, fuente: 'blue', fecha: at };
    }
  } catch { /* si la API falla, seguimos con el último valor conocido */ }
  if (s.usd_auto) return { valor: Number(s.usd_auto), fuente: 'blue (viejo)', fecha: s.usd_auto_at };
  return { valor: 0, fuente: 'sin cotización', fecha: null };
}

// Tablas de costo (mapa de líneas + lista de precios del proveedor). Se leen
// una sola vez y después se reusan para todos los pedidos.
async function costTables() {
  const [mapRows, priceRows, provs] = await Promise.all([
    sql`SELECT patron, articulo, factor, supplier_id FROM cost_map`,
    sql`SELECT supplier_id, articulo, precio FROM supplier_prices WHERE activo`,
    sql`SELECT id, nombre, moneda FROM suppliers ORDER BY id`,
  ]);
  return {
    mapa: new Map(mapRows.map((r) => [r.patron, r])),
    // La clave lleva el proveedor: dos proveedores pueden tener el mismo artículo.
    precios: new Map(priceRows.map((r) => [r.supplier_id + '|' + String(r.articulo).toUpperCase(), Number(r.precio)])),
    provs: new Map(provs.map((p) => [p.id, p])),
  };
}

// Costo en dólares de los items de un pedido. Devuelve también qué líneas
// quedaron sin costo asignado, para poder avisarlo en el panel.
// Reparte el costo de un pedido entre los proveedores que correspondan.
// Devuelve un renglón por proveedor, cada uno en su moneda.
function costoDe(items, t) {
  return costoLineasDe(
    // Las líneas mías (ventas de consignación con mercadería propia) no son de
    // ningún proveedor: no tienen costo que buscar ni hay que avisar que falta.
    (items || []).filter((it) => !it.propio)
      .map((it) => ({ linea: splitNombre(it.name).linea,
                      qty: Math.max(1, parseInt(it.qty, 10) || 1) })), t);
}

function costoLineasDe(lineas, t) {
  const porProv = new Map();
  const sinCosto = [];
  const visto = new Set();
  lineas.forEach((l) => {
    const m = t.mapa.get(norm(l.linea));
    const prov = m && m.supplier_id ? t.provs.get(m.supplier_id) : null;
    const precio = prov ? t.precios.get(prov.id + '|' + String(m.articulo).toUpperCase()) : undefined;
    if (precio == null) {
      if (l.qty && !visto.has(l.linea)) {
        visto.add(l.linea);
        sinCosto.push({ linea: l.linea, proveedor: prov ? prov.nombre : null });
      }
      return;
    }
    const cantidad = l.qty * (m.factor || 1);
    if (!cantidad) return;
    if (!porProv.has(prov.id)) {
      porProv.set(prov.id, { supplier_id: prov.id, nombre: prov.nombre,
                             moneda: prov.moneda || 'USD', monto: 0, items: [] });
    }
    const p = porProv.get(prov.id);
    p.monto += precio * cantidad;
    const ya = p.items.find((x) => x.articulo === m.articulo);
    if (ya) ya.cantidad += cantidad;
    else p.items.push({ articulo: m.articulo, cantidad, precio });
  });
  const detalle = [...porProv.values()].map((p) => ({ ...p, monto: Math.round(p.monto * 100) / 100 }));
  return { detalle, sinCosto };
}

async function costoItems(items) {
  return costoDe(items, await costTables());
}

// Pasa a pesos el costo repartido, usando la cotización para lo que está en dólares.
function costoEnPesos(detalle, dolar) {
  return Math.round((detalle || []).reduce((a, d) =>
    a + (d.moneda === 'USD' ? d.monto * (Number(dolar) || 0) : d.monto), 0));
}

module.exports = {
  enBlancoPorMedio,
  sql, ensureTables, splitNombre, norm,
  getSettings, setSetting, usdRate,
  costTables, costoDe, costoLineasDe, costoItems, costoEnPesos,
};
