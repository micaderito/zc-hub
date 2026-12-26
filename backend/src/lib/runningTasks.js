/**
 * Tareas de la Cola ML que este proceso está ejecutando ahora. El estado en la base no alcanza para
 * saberlo: volver a encolar la misma tarea (misma `idempotency_key`) la pasa de `processing` a
 * `pending` mientras el worker que la reclamó sigue escribiendo en ML. Con un contador y no un Set
 * porque, en ese caso, el worker puede reclamarla de nuevo antes de terminar la primera.
 */
const running = new Map();

export function markTaskRunning(id) {
  const key = String(id);
  running.set(key, (running.get(key) || 0) + 1);
}

export function markTaskFinished(id) {
  const key = String(id);
  const n = (running.get(key) || 0) - 1;
  if (n > 0) running.set(key, n);
  else running.delete(key);
}

export function isTaskRunning(id) {
  return running.has(String(id));
}
