<script setup>
// Histórico de versões de um arquivo: baixar uma versão antiga ou voltar a ela
import { ref, watch } from 'vue';
import VaultDialog from './VaultDialog.vue';
import { portalApi } from '../services/nexusApi';
import { formatTransferBytes } from '../utils/nativeDownload.js';

const props = defineProps({
  node: { type: Object, default: null }, // null: fechado
  canDownload: { type: Boolean, default: false },
  canRestore: { type: Boolean, default: false },
});
const emit = defineEmits(['close', 'download', 'restored']);

const versions = ref([]);
const loading = ref(false);
const error = ref('');
const confirming = ref(null);
const busy = ref(false);

const when = (value) =>
  value ? new Date(value).toLocaleString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

async function load(node) {
  versions.value = [];
  error.value = '';
  confirming.value = null;
  if (!node) return;
  loading.value = true;
  try {
    const { versions: list } = await portalApi.listStorageVersions(node.id);
    if (props.node?.id !== node.id) return;
    versions.value = list.map((v) => ({
      number: Number(v.version_number),
      size: Number(v.size_bytes),
      by: v.uploaded_by_email,
      at: v.created_at,
    }));
  } catch (err) {
    error.value = err?.message || 'Não foi possível carregar o histórico.';
  } finally {
    loading.value = false;
  }
}

async function restore(version) {
  busy.value = true;
  error.value = '';
  try {
    await portalApi.restoreStorageVersion(props.node.id, version.number);
    emit('restored', { node: props.node, version: version.number });
    await load(props.node);
  } catch (err) {
    error.value = err?.message || 'Não foi possível restaurar esta versão.';
  } finally {
    busy.value = false;
  }
}

watch(() => props.node, load, { immediate: true });
</script>

<template>
  <VaultDialog :open="Boolean(node)" title="Histórico de versões" :subtitle="node?.name || ''" icon="history" :busy="busy" data-testid="vault-versions" @close="emit('close')">
    <p v-if="error" role="alert" class="mb-3 rounded-xl bg-rose-500/10 px-3.5 py-2.5 text-xs font-medium text-rose-700 dark:text-rose-300">{{ error }}</p>
    <p v-if="loading">Carregando…</p>
    <p v-else-if="!versions.length && !error">Este arquivo ainda não tem versões guardadas.</p>
    <ol v-else class="-my-3 divide-y divide-slate-100 dark:divide-zinc-800">
      <li v-for="(v, i) in versions" :key="v.number" class="py-3">
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
          <div class="min-w-0 flex-1">
            <p class="font-semibold text-slate-900 dark:text-white">
              Versão {{ v.number }}<span v-if="i === 0" class="ml-2 rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-bold text-emerald-700 dark:text-emerald-300">atual</span>
            </p>
            <p class="mt-0.5 truncate text-xs text-slate-500 dark:text-zinc-400">{{ when(v.at) }} · {{ formatTransferBytes(v.size) }} · {{ v.by }}</p>
          </div>
          <button v-if="canDownload" type="button" class="min-h-[36px] rounded-lg px-3 text-xs font-bold hover:bg-slate-100 dark:hover:bg-zinc-800" :aria-label="`Baixar a versão ${v.number}`" @click="emit('download', v.number)">
            Baixar
          </button>
          <button
            v-if="canRestore && i > 0 && confirming !== v.number"
            type="button"
            class="min-h-[36px] rounded-lg px-3 text-xs font-bold text-brand-text-light hover:bg-brand/10 dark:text-brand-text-dark"
            :aria-label="`Restaurar a versão ${v.number}`"
            @click="confirming = v.number"
          >
            Restaurar
          </button>
        </div>
        <div v-if="confirming === v.number" class="mt-3 rounded-xl bg-slate-50 p-3.5 text-xs dark:bg-zinc-900">
          <p>O arquivo volta a ser como era na versão {{ v.number }}. A versão atual continua neste histórico.</p>
          <div class="mt-3 flex gap-2">
            <button type="button" class="min-h-[36px] rounded-lg bg-brand px-3 font-bold text-brand-fg disabled:opacity-60" :disabled="busy" @click="restore(v)">
              {{ busy ? 'Restaurando…' : `Restaurar a versão ${v.number}` }}
            </button>
            <button type="button" class="min-h-[36px] rounded-lg px-3 font-semibold hover:bg-slate-200/70 dark:hover:bg-zinc-800" :disabled="busy" @click="confirming = null">Cancelar</button>
          </div>
        </div>
      </li>
    </ol>
  </VaultDialog>
</template>
