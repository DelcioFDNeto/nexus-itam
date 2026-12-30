// src/utils/agentPackage.js
import { AGENT_VERSION } from './agentInventory';
import { microservicesApi } from '../services/microservicesClient';

const STATIC_PACKAGE_URL = '/downloads/NexusAgent.zip';

function clickDownload(href, fileName) {
  const a = document.createElement('a');
  a.href = href;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Baixa o pacote do agente já configurado para a empresa; sem o servidor, o pacote genérico. */
export async function downloadConfiguredAgentPackage() {
  const res = await microservicesApi.downloadAgentPackage().catch(() => null);
  if (!res?.blob) {
    clickDownload(STATIC_PACKAGE_URL, 'NexusAgent.zip');
    return;
  }
  const url = URL.createObjectURL(res.blob);
  clickDownload(url, `NexusAgent-Configurado-v${AGENT_VERSION}.zip`);
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
