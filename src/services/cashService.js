const { query } = require("../../db");

// ============================================
// MIGRACIÓN: columnas de auditoría de edición en movimientos_caja
// (idempotente, se ejecuta al iniciar el servidor)
// ============================================
exports.ensureEditColumns = async () => {
  await query(`
    ALTER TABLE movimientos_caja
      ADD COLUMN IF NOT EXISTS editado_por INTEGER REFERENCES usuarios(id),
      ADD COLUMN IF NOT EXISTS editado_en TIMESTAMP WITH TIME ZONE,
      ADD COLUMN IF NOT EXISTS monto_original NUMERIC,
      ADD COLUMN IF NOT EXISTS descripcion_original TEXT
  `);
};

// SQL reutilizable: datos de la última edición de un movimiento (alias mc)
// Requiere: LEFT JOIN ${EDITOR_JOIN}
exports.EDITOR_JOIN = `
  usuarios ued ON mc.editado_por = ued.id
  LEFT JOIN empleados eed ON ued.empleado_id = eed.id
  LEFT JOIN personas ped ON eed.persona_id = ped.id`;

exports.EDITOR_FIELDS = `
  mc.editado_por,
  CASE WHEN mc.editado_por IS NOT NULL
       THEN COALESCE(NULLIF(TRIM(CONCAT(ped.nombres, ' ', ped.apellidos)), ''), ued.username)
  END AS editado_por_nombre,
  TO_CHAR(mc.editado_en AT TIME ZONE 'America/La_Paz', 'DD/MM/YYYY, HH24:MI') AS editado_en,
  mc.monto_original,
  mc.descripcion_original`;

// ============================================
// SUCURSALES
// ============================================
exports.getBranches = async () => {
  const result = await query(
    "SELECT id, nombre, estado FROM sucursales WHERE estado = 1 ORDER BY nombre"
  );
  return result.rows;
};

// ============================================
// CAJAS POR SUCURSAL
// ============================================
exports.getCashBoxesByBranch = async (branchId) => {
  const result = await query(
    `SELECT 
      id, 
      nombre, 
      sucursal_id, 
      1 AS estado,
      estado_caja,
      COALESCE(total, 0) as total
     FROM cajas 
     WHERE sucursal_id = $1 
     ORDER BY nombre`,
    [branchId]
  );
  return result.rows;
};

// ============================================
// ESTADO DE CAJA
// ============================================
exports.getCashBoxStatus = async (cashBoxId) => {
  try {
    const result = await query(
      `SELECT COALESCE(total, 0) as monto_final, estado_caja
       FROM cajas 
       WHERE id = $1`,
      [cashBoxId]
    );

    if (result.rows.length === 0) {
      return { monto_final: "0", estado_caja: "cerrada" };
    }

    return result.rows[0];
  } catch (error) {
    console.error("Error al consultar estado de caja:", error);
    return { monto_final: "0", estado_caja: "cerrada" };
  }
};

// ============================================
// HELPER: construye WHERE para filtros de movimientos
// ============================================
function buildMovimientosWhere(cashBoxId, filters = {}) {
  const conditions = ["mc.caja_id = $1"];
  const params = [cashBoxId];
  let paramCount = 2;

  // --- Filtro por fecha (SIEMPRE en zona America/La_Paz) ---
  if (filters.dateFilterType === "specific" && filters.specificDate) {
    conditions.push(
      `DATE(mc.fecha AT TIME ZONE 'America/La_Paz') = $${paramCount}`
    );
    params.push(filters.specificDate);
    paramCount++;
  } else if (
    filters.dateFilterType === "range" &&
    filters.startDate &&
    filters.endDate
  ) {
    conditions.push(
      `DATE(mc.fecha AT TIME ZONE 'America/La_Paz') BETWEEN $${paramCount} AND $${
        paramCount + 1
      }`
    );
    params.push(filters.startDate, filters.endDate);
    paramCount += 2;
  }

  // --- Filtro por tipo ---
  if (filters.type && filters.type !== "all") {
    conditions.push(`mc.tipo = $${paramCount}`);
    params.push(filters.type);
    paramCount++;
  }

  // --- Filtro por empleado (por nombre completo) ---
  if (filters.empleado && filters.empleado !== "all") {
    conditions.push(`CONCAT(p.nombres, ' ', p.apellidos) = $${paramCount}`);
    params.push(filters.empleado);
    paramCount++;
  }

  return {
    whereClause: `WHERE ${conditions.join(" AND ")}`,
    params,
    paramCount,
  };
}

// ============================================
// MOVIMIENTOS POR CAJA (con filtros + paginación)
// ============================================
exports.getTransactionsByCashBox = async (
  cashBoxId,
  filters = {},
  page = 1,
  pageSize = 20
) => {
  try {
    console.log("🔍 Filtros recibidos en getTransactionsByCashBox:", filters);
    console.log("📄 Paginación:", { page, pageSize });

    const offset = (page - 1) * pageSize;
    const sortOrder = filters.sortOrder === "asc" ? "ASC" : "DESC";

    const { whereClause, params, paramCount } = buildMovimientosWhere(
      cashBoxId,
      filters
    );

    // Query para contar total
    const countQuery = `
      SELECT COUNT(*) as total_count 
      FROM movimientos_caja mc
      JOIN usuarios u ON mc.usuario_id = u.id
      JOIN empleados e ON u.empleado_id = e.id
      JOIN personas p ON e.persona_id = p.id
      ${whereClause}
    `;

    // Query para obtener movimientos con paginación
    // ⚠️ fecha formateada SIEMPRE en America/La_Paz
    const transactionsQuery = `
      SELECT 
        mc.id, 
        mc.caja_id, 
        mc.tipo, 
        mc.descripcion, 
        mc.monto, 
        TO_CHAR(mc.fecha AT TIME ZONE 'America/La_Paz', 'DD/MM/YYYY, HH24:MI:SS') as fecha,
        mc.usuario_id,
        mc.monto_anterior,
        mc.monto_actual,
        mc.venta_servicio_id,
        mc.venta_producto_id,
        CONCAT(p.nombres, ' ', p.apellidos) as empleado_nombre,
        ${exports.EDITOR_FIELDS}
      FROM movimientos_caja mc
      JOIN usuarios u ON mc.usuario_id = u.id
      JOIN empleados e ON u.empleado_id = e.id
      JOIN personas p ON e.persona_id = p.id
      LEFT JOIN ${exports.EDITOR_JOIN}
      ${whereClause}
      ORDER BY mc.fecha ${sortOrder}, mc.id ${sortOrder}
      LIMIT $${paramCount} OFFSET $${paramCount + 1}
    `;

    const transactionsParams = [...params, pageSize, offset];

    console.log("🔄 Ejecutando consultas para movimientos...");
    console.log("Where clause:", whereClause);
    console.log("Params:", transactionsParams);

    const [countResult, transactionsResult] = await Promise.all([
      query(countQuery, params),
      query(transactionsQuery, transactionsParams),
    ]);

    const totalCount = parseInt(countResult.rows[0]?.total_count || 0);
    console.log(
      `✅ Movimientos encontrados: ${transactionsResult.rows.length} de ${totalCount} totales`
    );

    return {
      transactions: transactionsResult.rows,
      pagination: {
        page,
        pageSize,
        total: totalCount,
        totalPages: Math.ceil(totalCount / pageSize) || 1,
      },
    };
  } catch (error) {
    console.error("❌ Error en getTransactionsByCashBox service:", error);
    throw error;
  }
};

// ============================================
// TOTALES DE MOVIMIENTOS (con los mismos filtros)
// ============================================
exports.getTransactionTotals = async (cashBoxId, filters = {}) => {
  try {
    console.log("📊 Calculando totales de movimientos con filtros:", filters);

    const { whereClause, params } = buildMovimientosWhere(cashBoxId, filters);

    const ingresosQuery = `
      SELECT COALESCE(SUM(mc.monto), 0) as total_ingresos
      FROM movimientos_caja mc
      JOIN usuarios u ON mc.usuario_id = u.id
      JOIN empleados e ON u.empleado_id = e.id
      JOIN personas p ON e.persona_id = p.id
      ${whereClause} AND mc.tipo IN ('ingreso', 'apertura')
    `;

    const egresosQuery = `
      SELECT COALESCE(SUM(mc.monto), 0) as total_egresos
      FROM movimientos_caja mc
      JOIN usuarios u ON mc.usuario_id = u.id
      JOIN empleados e ON u.empleado_id = e.id
      JOIN personas p ON e.persona_id = p.id
      ${whereClause} AND mc.tipo IN ('egreso', 'cierre')
    `;

    const [ingresosResult, egresosResult] = await Promise.all([
      query(ingresosQuery, params),
      query(egresosQuery, params),
    ]);

    const totalIngresos = parseFloat(
      ingresosResult.rows[0]?.total_ingresos || 0
    );
    const totalEgresos = parseFloat(egresosResult.rows[0]?.total_egresos || 0);

    console.log("📊 Resultados de totales:", { totalIngresos, totalEgresos });

    return {
      totalIngresos,
      totalEgresos,
      totalCaja: 0,
    };
  } catch (error) {
    console.error("❌ Error en getTransactionTotals service:", error);
    throw error;
  }
};

// ============================================
// MOVIMIENTOS DE LACTOBAR POR SUCURSAL
// ============================================
exports.getLactobarTransactionsByBranch = async (branchId) => {
  const result = await query(
    `SELECT 
      mc.id, 
      mc.caja_id, 
      mc.tipo, 
      mc.descripcion, 
      mc.monto, 
      TO_CHAR(mc.fecha AT TIME ZONE 'America/La_Paz', 'DD/MM/YYYY, HH24:MI:SS') as fecha,
      mc.usuario_id,
      CONCAT(p.nombres, ' ', p.apellidos) as empleado_nombre
     FROM movimientos_caja mc
     JOIN cajas c ON mc.caja_id = c.id
     JOIN usuarios u ON mc.usuario_id = u.id
     JOIN empleados e ON u.empleado_id = e.id
     JOIN personas p ON e.persona_id = p.id
     WHERE c.sucursal_id = $1 AND c.nombre ILIKE '%lactobar%'
     ORDER BY mc.fecha DESC`,
    [branchId]
  );
  return result.rows;
};

// ============================================
// HELPERS (crear movimientos desde ventas, apertura/cierre)
// ============================================
exports.registrarMovimiento = async ({
  cajaId,
  usuarioId,
  monto,
  tipo,
  descripcion,
  ventaServicioId = null,
  ventaProductoId = null,
}) => {
  const client = await require("../../db").pool.connect();

  try {
    await client.query("BEGIN");

    const cajaResult = await client.query(
      `SELECT COALESCE(total, 0) as total_actual FROM cajas WHERE id = $1 FOR UPDATE`,
      [cajaId]
    );

    if (cajaResult.rows.length === 0) {
      throw new Error("Caja no encontrada");
    }

    const montoAnterior = parseFloat(cajaResult.rows[0].total_actual);

    let montoActual = montoAnterior;
    if (tipo === "ingreso" || tipo === "apertura") {
      montoActual = montoAnterior + parseFloat(monto);
    } else if (tipo === "egreso" || tipo === "cierre") {
      montoActual = montoAnterior - parseFloat(monto);
    }

    const insertResult = await client.query(
      `INSERT INTO movimientos_caja 
        (caja_id, usuario_id, monto, tipo, descripcion, monto_anterior, monto_actual, 
         venta_servicio_id, venta_producto_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        cajaId,
        usuarioId,
        monto,
        tipo,
        descripcion,
        montoAnterior,
        montoActual,
        ventaServicioId,
        ventaProductoId,
      ]
    );

    await client.query(`UPDATE cajas SET total = $1 WHERE id = $2`, [
      montoActual,
      cajaId,
    ]);

    await client.query("COMMIT");

    return insertResult.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

exports.abrirCaja = async ({ cajaId, usuarioId, montoInicial }) => {
  const client = await require("../../db").pool.connect();

  try {
    await client.query("BEGIN");

    const cajaResult = await client.query(
      `SELECT estado_caja FROM cajas WHERE id = $1 FOR UPDATE`,
      [cajaId]
    );

    if (cajaResult.rows.length === 0) {
      throw new Error("Caja no encontrada");
    }

    if (cajaResult.rows[0].estado_caja === "abierta") {
      throw new Error("La caja ya está abierta");
    }

    await client.query(
      `UPDATE cajas SET estado_caja = 'abierta', total = $1 WHERE id = $2`,
      [montoInicial, cajaId]
    );

    await client.query(
      `INSERT INTO movimientos_caja 
        (caja_id, usuario_id, monto, tipo, descripcion, monto_anterior, monto_actual)
       VALUES ($1, $2, $3, 'apertura', $4, 0, $3)`,
      [cajaId, usuarioId, montoInicial, "Apertura de caja"]
    );

    await client.query("COMMIT");

    return { success: true, montoInicial };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

exports.cerrarCaja = async ({ cajaId, usuarioId, montoFinal }) => {
  const client = await require("../../db").pool.connect();

  try {
    await client.query("BEGIN");

    const cajaResult = await client.query(
      `SELECT estado_caja, COALESCE(total, 0) as total_actual FROM cajas WHERE id = $1 FOR UPDATE`,
      [cajaId]
    );

    if (cajaResult.rows.length === 0) {
      throw new Error("Caja no encontrada");
    }

    if (cajaResult.rows[0].estado_caja !== "abierta") {
      throw new Error("La caja no está abierta");
    }

    const montoAnterior = parseFloat(cajaResult.rows[0].total_actual);

    await client.query(
      `UPDATE cajas SET estado_caja = 'cerrada', total = $1 WHERE id = $2`,
      [montoFinal, cajaId]
    );

    await client.query(
      `INSERT INTO movimientos_caja 
        (caja_id, usuario_id, monto, tipo, descripcion, monto_anterior, monto_actual)
       VALUES ($1, $2, $3, 'cierre', $4, $5, $3)`,
      [cajaId, usuarioId, montoFinal, "Cierre de caja", montoAnterior]
    );

    await client.query("COMMIT");

    return { success: true, montoFinal };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

// ============================================
// EDITAR MOVIMIENTO DEL DÍA (solo admin)
// - Solo ingresos/egresos registrados HOY (America/La_Paz)
// - Si cambia el monto, recalcula monto_anterior/monto_actual de los
//   movimientos posteriores y el total de la caja
// ============================================
exports.updateTransaction = async (transactionId, { monto, descripcion }, actor = {}) => {
  const idNum = parseInt(transactionId, 10);
  if (!Number.isInteger(idNum) || idNum <= 0) {
    const err = new Error("ID de movimiento inválido");
    err.statusCode = 400;
    throw err;
  }

  const hasMonto = monto !== undefined && monto !== null && monto !== "";
  const hasDescripcion = descripcion !== undefined && descripcion !== null;

  if (!hasMonto && !hasDescripcion) {
    const err = new Error("No hay cambios para guardar");
    err.statusCode = 400;
    throw err;
  }

  let nuevoMonto = null;
  if (hasMonto) {
    nuevoMonto = Math.round(parseFloat(monto) * 100) / 100;
    if (!Number.isFinite(nuevoMonto) || nuevoMonto <= 0) {
      const err = new Error("El monto debe ser un número mayor a 0");
      err.statusCode = 400;
      throw err;
    }
  }

  let nuevaDescripcion = null;
  if (hasDescripcion) {
    nuevaDescripcion = String(descripcion).trim();
    if (!nuevaDescripcion) {
      const err = new Error("La descripción no puede estar vacía");
      err.statusCode = 400;
      throw err;
    }
  }

  const client = await require("../../db").pool.connect();

  try {
    await client.query("BEGIN");

    const movResult = await client.query(
      `SELECT mc.id, mc.caja_id, mc.tipo, mc.monto, mc.descripcion, mc.fecha,
              mc.venta_servicio_id, mc.venta_producto_id,
              DATE(mc.fecha AT TIME ZONE 'America/La_Paz') =
                DATE(NOW() AT TIME ZONE 'America/La_Paz') AS es_hoy
       FROM movimientos_caja mc
       WHERE mc.id = $1
       FOR UPDATE`,
      [idNum]
    );

    if (movResult.rows.length === 0) {
      const err = new Error("Movimiento no encontrado");
      err.statusCode = 404;
      throw err;
    }

    const mov = movResult.rows[0];

    if (!mov.es_hoy) {
      const err = new Error("Solo se pueden editar movimientos del día");
      err.statusCode = 400;
      throw err;
    }

    if (mov.tipo !== "ingreso" && mov.tipo !== "egreso") {
      const err = new Error(
        "Solo se pueden editar ingresos y egresos (no aperturas ni cierres)"
      );
      err.statusCode = 400;
      throw err;
    }

    const montoAnteriorMov = parseFloat(mov.monto) || 0;
    const cambiaMonto =
      nuevoMonto !== null && Math.abs(nuevoMonto - montoAnteriorMov) >= 0.005;

    if (cambiaMonto && (mov.venta_servicio_id || mov.venta_producto_id)) {
      const err = new Error(
        "Este movimiento pertenece a una venta; su monto debe corregirse desde Control de Ventas. Solo se puede editar la descripción."
      );
      err.statusCode = 400;
      throw err;
    }

    // Bloquear la caja para recalcular de forma consistente
    const cajaResult = await client.query(
      `SELECT COALESCE(total, 0) AS total_actual FROM cajas WHERE id = $1 FOR UPDATE`,
      [mov.caja_id]
    );
    if (cajaResult.rows.length === 0) {
      throw new Error("Caja no encontrada");
    }

    if (cambiaMonto) {
      // Efecto del cambio sobre el saldo: +delta en ingreso, -delta en egreso
      const delta = nuevoMonto - montoAnteriorMov;
      const efecto = mov.tipo === "ingreso" ? delta : -delta;

      await client.query(
        `UPDATE movimientos_caja
         SET monto = $1, monto_actual = COALESCE(monto_actual, 0) + $2
         WHERE id = $3`,
        [nuevoMonto, efecto, idNum]
      );

      // Propagar a los movimientos posteriores hasta la siguiente apertura/cierre
      const posteriores = await client.query(
        // La fecha de referencia se toma en SQL para no perder los
        // microsegundos al pasar por un Date de JS
        `SELECT m.id, m.tipo
         FROM movimientos_caja m,
              (SELECT fecha FROM movimientos_caja WHERE id = $2) ref
         WHERE m.caja_id = $1 AND m.id <> $2
           AND (m.fecha > ref.fecha OR (m.fecha = ref.fecha AND m.id > $2))
         ORDER BY m.fecha ASC, m.id ASC`,
        [mov.caja_id, idNum]
      );

      let afectaTotalCaja = true;
      for (const p of posteriores.rows) {
        if (p.tipo === "cierre" || p.tipo === "apertura") {
          // El saldo se reinicia aquí: solo cambia lo que "había antes"
          await client.query(
            `UPDATE movimientos_caja
             SET monto_anterior = COALESCE(monto_anterior, 0) + $1
             WHERE id = $2`,
            [efecto, p.id]
          );
          afectaTotalCaja = false;
          break;
        }
        await client.query(
          `UPDATE movimientos_caja
           SET monto_anterior = COALESCE(monto_anterior, 0) + $1,
               monto_actual = COALESCE(monto_actual, 0) + $1
           WHERE id = $2`,
          [efecto, p.id]
        );
      }

      if (afectaTotalCaja) {
        await client.query(
          `UPDATE cajas SET total = COALESCE(total, 0) + $1 WHERE id = $2`,
          [efecto, mov.caja_id]
        );
      }
    }

    const cambiaDescripcion =
      nuevaDescripcion !== null && nuevaDescripcion !== mov.descripcion;

    if (cambiaDescripcion) {
      await client.query(
        `UPDATE movimientos_caja SET descripcion = $1 WHERE id = $2`,
        [nuevaDescripcion, idNum]
      );
    }

    if (cambiaMonto || cambiaDescripcion) {
      // Auditoría: quién/cuándo editó y los valores originales (solo la 1ª vez)
      await client.query(
        `UPDATE movimientos_caja
         SET editado_por = $1,
             editado_en = NOW(),
             monto_original = COALESCE(monto_original, $2),
             descripcion_original = COALESCE(descripcion_original, $3)
         WHERE id = $4`,
        [actor.usuarioId || null, montoAnteriorMov, mov.descripcion, idNum]
      );
    }

    await client.query("COMMIT");

    console.log(
      `✏️ Movimiento #${idNum} editado por usuario ${actor.usuarioId} (${actor.username}):`,
      {
        montoAntes: montoAnteriorMov,
        montoDespues: cambiaMonto ? nuevoMonto : montoAnteriorMov,
        descripcionAntes: mov.descripcion,
        descripcionDespues: nuevaDescripcion ?? mov.descripcion,
      }
    );

    return { success: true, id: idNum };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};
