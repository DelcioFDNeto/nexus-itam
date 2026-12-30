<script setup>
// Pasta do Nexus Vault no Explorer: conectar este computador e ver os já conectados
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import PortalIcon from './PortalIcon.vue';
import VaultDialog from './VaultDialog.vue';
import { portalApi } from '../services/nexusApi';
import { formatRelative } from '../utils/relativeTime';
import { connectLink, openVaultLink } from '../utils/vaultProtocol';

const POLL_MS = 2000;
const SLOW_AFTER_MS = 25_000;
// O computador dá notícia a cada 15 min mesmo parado
const ONLINE_WITHIN_MS = 20 * 60_000;

const STATES = {
  up_to_date: ['Em dia', 'bg-emerald-500'],
  syncing: ['Sincronizando', 'bg-sky-500'],
  paused: ['Pausado', 'bg-slate-400'],
  attention: ['Precisa de atenção', 'bg-amber-500'],
  folder_missing: ['A pasta não foi encontrada', 'bg-rose-500'],
};

const onWindows = /Windows/i.test(globalThis.navigator?.userAgent || '');

const props = defineProps({
  open: { type: Boolean, default: false },
  downloadingAgent: { type: Boolean, default: false },
});
const emit = defineEmits(['close', 'get-agent']);

const devices = ref([]);
const loading = ref(false);
const error = ref('');
const step = ref('idle'); // idle | starting | waiting | expired | done
const slow = ref(false);
const connected = ref(null);
const leaving = ref(null); // computador que a pessoa vai desconectar
const wipe = ref(false);
const busy = ref(false);
let attempt = 0; // muda a cada tentativa: a espera antiga para sozinha

const mine = computed(() => devices.value.filter((d) => d.active || (d.wipeRequestedAt && !d.wipedAt)));

function describe(device) {
  if (!device.active) return { text: 'Os arquivos do cofre serão apagados quando ele voltar à internet', dot: 'bg-rose-500' };
  const seen = device.status?.reportedAt || device.lastSeenAt;
  if (seen && Date.now() - new Date(seen).getTime() > ONLINE_WITHIN_MS) {
    return { text: `Visto ${formatRelative(seen)}`, dot: 'bg-slate-300 dark:bg-zinc-600' };
  }
  const [text, dot] = STATES[device.status?.state] || ['Conectado', 'bg-emerald-500'];
  return { text, dot };
}

async function load() {
  loading.value = devices.value.length === 0;
  try {
    devices.value = (await portalApi.listSyncDevices()).devices || [];
  } catch (err) {
    error.value = err?.message || 'Não foi possível carregar seus computadores.';
  } finally {
    loading.value = false;
  }
}

async function connect() {
  const current = ++attempt;
  const active = () => current === attempt;
  error.value = '';
  slow.value = false;
  connected.value = null;
  step.value = 'starting';
  try {
    const known = new Set(((await portalApi.listSyncDevices()).devices || []).map((d) => d.id));
    const pairing = await portalApi.createSyncPairing();
    if (!active()) return;
    step.value = 'waiting';
    openVaultLink(connectLink(pairing.code));
    const startedAt = Date.now();
    while (Date.now() - startedAt < pairing.expiresInSeconds * 1000) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      if (!active()) return;
      slow.value = Date.now() - startedAt > SLOW_AFTER_MS;
      const list = await portalApi.listSyncDevices().catch(() => null); // rede oscilou: tenta na próxima volta
      if (!active() || !list) continue;
      devices.value = list.devices || [];
      const fresh = devices.value.find((d) => d.active && !known.has(d.id));
      if (fresh) {
        connected.value = fresh;
        step.value = 'done';
        return;
      }
    }
    step.value = 'expired';
  } catch (err) {
    if (!active()) return;
    step.value = 'idle';
    error.value = err?.message || 'Não foi possível iniciar a conexão.';
  }
}

function stopWaiting() {
  attempt += 1;
  step.value = 'idle';
  slow.value = false;
}

function askDisconnect(device) {
  leaving.value = device.id;
  wipe.value = false;
}

async function disconnect(device) {
  busy.value = true;
  error.value = '';
  try {
    await portalApi.disconnectSyncDevice(device.id, { wipe: wipe.value });
    leaving.value = null;
    if (connected.value?.id === device.id) stopWaiting();
    await load();
  } catch (err) {
    error.value = err?.message || 'Não foi possível desconectar o computador.';
  } finally {
    busy.value = false;
  }
}

watch(
  () => props.open,
  (open) => {
    stopWaiting();
    leaving.value = null;
    error.value = '';
    if (open) load();
  },
);
onBeforeUnmount(stopWaiting);
</script>

<template>
  <VaultDialog
    :open="open"
    title="Nexus Vault no Explorer"
    subtitle="Os arquivos do cofre numa pasta comum do Windows"
    data-testid="vault-computers"
    @close="emit('close')"
  >
    <p v-if="error" role="alert" class="mb-4 rounded-xl bg-rose-500/10 px-3.5 py-2.5 text-xs font-medium text-rose-700 dark:text-rose-300">
      {{ error }}
    </p>

    <section aria-live="polite">
      <template v-if="step === 'idle' || step === 'starting'">
        <p class="leading-relaxed">
          Seus arquivos aparecem numa pasta do computador e só ocupam espaço no disco depois de abertos. O que você salvar nela vai para o cofre.
        </p>
        <p v-if="!onWindows" class="mt-4 rounded-xl bg-slate-100 px-3.5 py-3 text-xs font-medium dark:bg-zinc-900">
          Para conectar, abra o portal no computador Windows em que você quer a pasta.
        </p>
        <button
          v-else
          type="button"
          data-testid="vault-connect"
          class="mt-4 min-h-[44px] w-full rounded-xl bg-brand px-4 font-bold text-brand-fg hover:bg-brand-dark disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-ring focus-visible:ring-offset-2 dark:focus-visible:ring-offset-[#111113]"
          :disabled="step === 'starting'"
          @click="connect"
        >
          {{ step === 'starting' ? 'Preparando…' : 'Conectar este computador' }}
        </button>
      </template>

      <template v-else-if="step === 'waiting'">
        <p class="flex items-center gap-2 font-bold text-slate-900 dark:text-white">
          <PortalIcon name="refresh-cw" :size="16" class="motion-safe:animate-spin text-brand-text-light dark:text-brand-text-dark" />
          Esperando sua confirmação neste computador
        </p>
        <ol class="mt-3 space-y-2 list-decimal pl-5 leading-relaxed">
          <li>Se o navegador perguntar, permita abrir o <strong>NexusAgent</strong>.</li>
          <li>Na janela do Nexus Vault, confira a conta e clique em <strong>Conectar</strong>.</li>
        </ol>
        <div v-if="slow" data-testid="vault-connect-slow" class="mt-4 rounded-xl bg-amber-500/10 p-3.5 text-xs leading-relaxed text-amber-900 dark:text-amber-200">
          <p>
            <strong>Nada apareceu?</strong> Este computador precisa do Agente Nexus 3.12 ou mais novo, com o ícone NX perto do relógio.
          </p>
          <div class="mt-3 flex flex-wrap gap-2">
            <button type="button" class="min-h-[36px] rounded-lg bg-amber-600 px-3 font-bold text-white disabled:opacity-60" :disabled="downloadingAgent" @click="emit('get-agent')">
              {{ downloadingAgent ? 'Preparando…' : 'Baixar o agente' }}
            </button>
            <button type="button" class="min-h-[36px] rounded-lg border border-amber-600/40 px-3 font-bold" @click="connect">Tentar de novo</button>
          </div>
        </div>
        <button type="button" class="mt-4 min-h-[36px] text-xs font-semibold text-slate-500 underline underline-offset-2 dark:text-zinc-400" @click="stopWaiting">
          Cancelar
        </button>
      </template>

      <template v-else-if="step === 'done'">
        <p class="flex items-center gap-2 font-bold text-emerald-700 dark:text-emerald-300">
          <PortalIcon name="check-circle" :size="18" />
          {{ connected.name }} está conectado
        </p>
        <p class="mt-2 leading-relaxed">A pasta abre no Explorer em instantes. O ícone de nuvem perto do relógio mostra o andamento.</p>
      </template>

      <template v-else>
        <p class="font-bold text-slate-900 dark:text-white">O pedido de conexão venceu</p>
        <p class="mt-2 leading-relaxed">Ele vale por 2 minutos. Tente de novo e confirme na janela que o agente abrir.</p>
        <button type="button" class="mt-4 min-h-[44px] w-full rounded-xl bg-brand px-4 font-bold text-brand-fg" @click="connect">Tentar de novo</button>
      </template>
    </section>

    <section v-if="loading || mine.length" class="mt-6 border-t border-slate-200 pt-4 dark:border-zinc-800">
      <h4 class="text-xs font-bold text-slate-500 dark:text-zinc-400">Seus computadores</h4>
      <p v-if="loading" class="mt-3 text-xs">Carregando…</p>
      <ul v-else class="mt-1 divide-y divide-slate-100 dark:divide-zinc-800">
        <li v-for="d in mine" :key="d.id" class="py-3">
          <div class="flex items-center gap-3">
            <PortalIcon name="monitor" :size="18" class="shrink-0 text-slate-400" />
            <div class="min-w-0 flex-1">
              <p class="truncate font-semibold text-slate-900 dark:text-white">{{ d.name }}</p>
              <p class="mt-0.5 flex items-center gap-1.5 text-xs text-slate-500 dark:text-zinc-400">
                <span class="h-2 w-2 shrink-0 rounded-full" :class="describe(d).dot" aria-hidden="true" />
                {{ describe(d).text }}
              </p>
            </div>
            <button
              v-if="d.active && leaving !== d.id"
              type="button"
              class="min-h-[36px] shrink-0 rounded-lg px-3 text-xs font-bold text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
              :aria-label="`Desconectar ${d.name}`"
              @click="askDisconnect(d)"
            >
              Desconectar
            </button>
          </div>
          <div v-if="leaving === d.id" class="mt-3 rounded-xl bg-slate-50 p-3.5 text-xs leading-relaxed dark:bg-zinc-900">
            <p>
              {{ wipe
                ? 'A pasta do cofre será apagada desse computador, inclusive o que ainda não foi enviado. No cofre nada muda.'
                : 'Ele para de sincronizar. Os arquivos já baixados continuam lá e no cofre nada muda.' }}
            </p>
            <label class="mt-3 flex items-start gap-2 font-semibold text-slate-900 dark:text-white">
              <input v-model="wipe" type="checkbox" class="mt-0.5 h-4 w-4 accent-rose-600" />
              Apagar também a cópia desse computador (perdido, roubado ou devolvido)
            </label>
            <div class="mt-3 flex gap-2">
              <button type="button" class="min-h-[36px] rounded-lg bg-rose-600 px-3 font-bold text-white disabled:opacity-60" :disabled="busy" @click="disconnect(d)">
                {{ busy ? 'Desconectando…' : wipe ? 'Desconectar e apagar' : 'Desconectar' }}
              </button>
              <button type="button" class="min-h-[36px] rounded-lg px-3 font-semibold hover:bg-slate-200/70 dark:hover:bg-zinc-800" :disabled="busy" @click="leaving = null">
                Cancelar
              </button>
            </div>
          </div>
        </li>
      </ul>
    </section>
  </VaultDialog>
</template>
