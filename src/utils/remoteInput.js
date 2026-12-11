// src/utils/remoteInput.js
// -----------------------------------------------------------------------------
// Teclado do técnico -> evento remoto do NexusDesk.
//  - Caractere comum (acentos, ç, AltGr do ABNT2): vai como texto Unicode, que
//    independe do layout do teclado da máquina remota.
//  - Qualquer coisa com Ctrl/Alt/Win, setas, F1-F24, Enter, Esc...: vai como
//    combinação com o código físico da tecla (KeyboardEvent.code); o agente
//    pressiona os modificadores, a tecla e solta na ordem inversa.
// -----------------------------------------------------------------------------

// Teclas que só valem combinadas: seguem junto com a próxima tecla.
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'OS', 'Dead', 'Process', 'Unidentified']);

/** Evento de teclado do navegador -> { type: 'text' } | { type: 'keycombo' } | null. */
export const keyboardEventToRemote = (e) => {
  if (!e || MODIFIER_KEYS.has(e.key)) return null;
  const altGraph = typeof e.getModifierState === 'function' && e.getModifierState('AltGraph');
  const printable = typeof e.key === 'string' && [...e.key].length === 1;
  if (printable && (altGraph || (!e.ctrlKey && !e.altKey && !e.metaKey))) {
    return { type: 'text', text: e.key };
  }
  return {
    type: 'keycombo',
    code: String(e.code || ''),
    key: String(e.key || ''),
    ctrl: Boolean(e.ctrlKey),
    shift: Boolean(e.shiftKey),
    alt: Boolean(e.altKey),
    win: Boolean(e.metaKey),
  };
};
