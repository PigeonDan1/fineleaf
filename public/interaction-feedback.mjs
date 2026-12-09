export function setWorking(control, busy) {
  control.disabled = busy;
  if (busy) control.setAttribute('aria-busy', 'true');
  else control.removeAttribute('aria-busy');
}

export async function copyText(control, value, notify, success) {
  if (control.disabled) return;
  setWorking(control, true);
  try {
    await navigator.clipboard.writeText(value);
    notify(success);
  } catch {
    notify('clipboardFailed');
  } finally {
    setWorking(control, false);
  }
}
