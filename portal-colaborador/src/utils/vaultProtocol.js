// portal-colaborador/src/utils/vaultProtocol.js
// =============================================================================
// Links nexusvault:// — chamam o Agente Nexus instalado neste computador.
//   edit:    abre um arquivo no programa dele e devolve cada Ctrl+S ao cofre
//   connect: liga este computador à pasta do Nexus Vault no Explorer
// =============================================================================

import { GATEWAY_BASE_URL } from '../services/nexusApi';

function vaultLink(action, params) {
  const api = String(GATEWAY_BASE_URL || 'https://itam-api-164-152-195-199.sslip.io').replace(/\/$/, '');
  return `nexusvault://${action}?${Object.entries({ api, ...params })
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join('&')}`;
}

export const editLink = (sessionToken) => vaultLink('edit', { token: sessionToken });
export const connectLink = (code) => vaultLink('connect', { code });

export function openVaultLink(url) {
  if (typeof document === 'undefined' || !url) return;
  const link = document.createElement('a');
  link.href = url;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  setTimeout(() => link.remove(), 300);
}

/** Endereço que abre o portal direto em um item do cofre. */
export function itemLink(nodeId) {
  return `${window.location.origin}/?tab=cloud&item=${encodeURIComponent(nodeId)}`;
}

/**
 * O que o endereço pediu (?item=, ?ver=versoes, ?conectar=1), uma vez só: sai da
 * barra de endereços para recarregar a página não repetir o pedido.
 */
export function takeVaultRequest() {
  try {
    const url = new URL(window.location.href);
    const itemId = url.searchParams.get('item') || '';
    const request = {
      itemId: /^[A-Za-z0-9-]{1,64}$/.test(itemId) ? itemId : '',
      versions: url.searchParams.get('ver') === 'versoes',
      connect: url.searchParams.get('conectar') === '1',
    };
    for (const name of ['item', 'ver', 'conectar']) url.searchParams.delete(name);
    if (url.href !== window.location.href) window.history.replaceState(null, '', url);
    return request;
  } catch {
    return { itemId: '', versions: false, connect: false };
  }
}
