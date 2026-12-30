<script setup>
// Lixeira pessoal: o que a própria pessoa excluiu, no portal ou no Explorer
import { ref, watch } from 'vue';
import PortalIcon from './PortalIcon.vue';
import VaultDialog from './VaultDialog.vue';
import { portalApi } from '../services/nexusApi';
import { formatRelative } from '../utils/relativeTime';

const props = defineProps({ open: { type: Boolean, default: false } });
const emit = defineEmits(['close', 'restored']);

const items = ref([]);
const loading = ref(false);
const error = ref('');
const restoring = ref('');

async function load() {
  loading.value = true;
  error.value = '';
  try {
    items.value = (await portalApi.listMyStorageTrash()).items || [];
  } catch (err) {
    error.value = err?.message || 'Não foi possível abrir a lixeira.';
  } finally {
    loading.value = false;
  }
}

async function restore(item) {
  restoring.value = item.id;
  error.value = '';
  try {
    await portalApi.restoreMyStorageTrash(item.id);
    items.value = items.value.filter((i) => i.id !== item.id);
    emit('restored', item);
  } catch (err) {
    error.value = err?.message || `Não foi possível restaurar "${item.name}".`;
  } finally {
    restoring.value = '';
  }
}

watch(
  () => props.open,
  (open) => {
    if (open) load();
  },
);
</script>

<template>
  <VaultDialog :open="open" title="Sua lixeira" subtitle="O que você excluiu nos últimos 30 dias" icon="trash-2" data-testid="vault-trash" @close="emit('close')">
    <p v-if="error" role="alert" class="mb-3 rounded-xl bg-rose-500/10 px-3.5 py-2.5 text-xs font-medium text-rose-700 dark:text-rose-300">{{ error }}</p>
    <p v-if="loading">Carregando…</p>
    <p v-else-if="!items.length && !error">Nada por aqui. O que você excluir, no portal ou na pasta do Explorer, fica guardado por 30 dias.</p>
    <ul v-else class="-my-3 divide-y divide-slate-100 dark:divide-zinc-800">
      <li v-for="item in items" :key="item.id" class="flex items-center gap-3 py-3">
        <PortalIcon :name="item.type === 'folder' ? 'folder' : 'file-text'" :size="18" class="shrink-0 text-slate-400" />
        <div class="min-w-0 flex-1">
          <p class="truncate font-semibold text-slate-900 dark:text-white">{{ item.name }}</p>
          <p class="mt-0.5 truncate text-xs text-slate-500 dark:text-zinc-400">Excluído {{ formatRelative(item.trashedAt) }} · sai de vez {{ formatRelative(item.purgeAt) }}</p>
        </div>
        <button
          type="button"
          class="min-h-[36px] shrink-0 rounded-lg px-3 text-xs font-bold text-brand-text-light hover:bg-brand/10 disabled:opacity-60 dark:text-brand-text-dark"
          :aria-label="`Restaurar ${item.name}`"
          :disabled="Boolean(restoring)"
          @click="restore(item)"
        >
          {{ restoring === item.id ? 'Restaurando…' : 'Restaurar' }}
        </button>
      </li>
    </ul>
  </VaultDialog>
</template>
