<script setup>
// Moldura das janelas do Nexus Vault: título, fechar, Esc, foco preso dentro dela
import { ref, toRef } from 'vue';
import PortalIcon from './PortalIcon.vue';
import { useModalDialog } from '../composables/useModalDialog';

const props = defineProps({
  open: { type: Boolean, default: false },
  title: { type: String, required: true },
  subtitle: { type: String, default: '' },
  icon: { type: String, default: 'hard-drive' },
  busy: { type: Boolean, default: false },
});
const emit = defineEmits(['close']);

const panel = ref(null);
const { requestClose, handleBackdropClick } = useModalDialog({
  isOpen: toRef(props, 'open'),
  dialogRef: panel,
  initialFocusRef: panel,
  isBusy: () => props.busy,
  onClose: () => emit('close'),
});
</script>

<template>
  <div
    v-if="open"
    class="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4 motion-safe:animate-fade-in"
    @click.self="handleBackdropClick"
  >
    <div
      ref="panel"
      role="dialog"
      aria-modal="true"
      :aria-label="title"
      tabindex="-1"
      class="w-full sm:max-w-lg max-h-[92vh] rounded-t-2xl sm:rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-[#111113] shadow-2xl overflow-hidden flex flex-col outline-none"
    >
      <header class="px-5 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center gap-3">
        <span class="w-9 h-9 rounded-xl bg-brand/10 text-brand-text-light dark:text-brand-text-dark flex items-center justify-center shrink-0">
          <PortalIcon :name="icon" :size="18" />
        </span>
        <div class="min-w-0 flex-1">
          <h3 class="text-sm font-bold text-slate-900 dark:text-white truncate">{{ title }}</h3>
          <p v-if="subtitle" class="text-xs text-slate-500 dark:text-zinc-400 truncate">{{ subtitle }}</p>
        </div>
        <button
          type="button"
          aria-label="Fechar"
          class="w-9 h-9 rounded-lg flex items-center justify-center text-slate-500 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-ring"
          :disabled="busy"
          @click="requestClose()"
        >
          <PortalIcon name="x" :size="16" />
        </button>
      </header>
      <div class="p-5 overflow-y-auto text-sm text-slate-700 dark:text-zinc-300">
        <slot />
      </div>
    </div>
  </div>
</template>
