/**
 * Tareas de la Cola ML que este proceso está ejecutando ahora. El lock en la base ya lo dice, pero vence
 * si fallan los latidos (la base no contesta) aunque el worker siga escribiendo en ML: con esto no se
 * puede borrar igual. Es un contador porque, en ese caso, el mismo proceso puede volver a reclamarla
 * antes de terminar la primera.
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
