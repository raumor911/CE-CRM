const PAGE = 1000;

/**
 * Lee todas las filas. PostgREST recorta cada respuesta sin avisar, así que se pagina hasta recibir una vacía.
 * La consulta debe llevar un orden total (terminar en una columna única).
 */
export const fetchAll = async <T = any>(
  query: () => { range: (from: number, to: number) => PromiseLike<{ data: any; error: any }> },
): Promise<T[]> => {
  const rows: T[] = [];
  for (;;) {
    const { data, error } = await query().range(rows.length, rows.length + PAGE - 1);
    if (error) throw error;
    if (!data?.length) return rows;
    rows.push(...data);
  }
};
