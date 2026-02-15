const els = {
  sourceCount: document.getElementById('sourceCount'),
  enabledCount: document.getElementById('enabledCount'),
  manualCount: document.getElementById('manualCount'),
  nodeCount: document.getElementById('nodeCount'),
  lastSuccess: document.getElementById('lastSuccess'),
  sourceForm: document.getElementById('sourceForm'),
  sourceName: document.getElementById('sourceName'),
  sourceUrl: document.getElementById('sourceUrl'),
  sourceEnabled: document.getElementById('sourceEnabled'),
  manualNodeForm: document.getElementById('manualNodeForm'),
  manualNodeName: document.getElementById('manualNodeName'),
  manualNodeValue: document.getElementById('manualNodeValue'),
  manualNodeEnabled: document.getElementById('manualNodeEnabled'),
  sourceTable: document.getElementById('sourceTable'),
  manualNodeTable: document.getElementById('manualNodeTable'),
  rowTpl: document.getElementById('rowTpl'),
  nodeRowTpl: document.getElementById('nodeRowTpl'),
  refreshBtn: document.getElementById('refreshBtn'),
  logoutBtn: document.getElementById('logoutBtn'),
  subBase64: document.getElementById('subBase64'),
  rotateTokenBtn: document.getElementById('rotateTokenBtn'),
  preview: document.getElementById('preview'),
  importLoon: document.getElementById('importLoon'),
  importVerge: document.getElementById('importVerge'),
  importV2rayN: document.getElementById('importV2rayN'),
  importShadowrocket: document.getElementById('importShadowrocket')
};

let currentStatus = null;

function toast(msg) {
  window.alert(msg);
}

function fmtDate(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toLocaleString();
}

async function req(url, options = {}) {
  const resp = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options
  });

  const data = await resp.json().catch(() => ({}));
  if (resp.status === 401) {
    location.href = '/login';
    throw new Error('登录已失效');
  }
  if (!resp.ok || data.ok === false) {
    throw new Error(data.error || `请求失败: ${resp.status}`);
  }
  return data;
}

function toShadowrocket(url) {
  try {
    return `shadowrocket://add/sub://${btoa(url)}?remark=${encodeURIComponent('NodeAggregator')}`;
  } catch {
    return '#';
  }
}

function wireImportLinks(base64Url) {
  const enc = encodeURIComponent(base64Url);
  els.importLoon.href = `loon://import?nodelist=${enc}`;
  els.importVerge.href = `clash-verge://install-config?url=${enc}&name=${encodeURIComponent('NodeAggregator')}`;
  els.importV2rayN.href = `v2rayn://install-sub?url=${enc}&name=${encodeURIComponent('NodeAggregator')}`;
  els.importShadowrocket.href = toShadowrocket(base64Url);
}

function renderSources(sources) {
  els.sourceTable.innerHTML = '';

  for (const source of sources) {
    const node = els.rowTpl.content.firstElementChild.cloneNode(true);
    node.querySelector('[data-key="name"]').textContent = source.name;
    node.querySelector('[data-key="enabled"]').textContent = source.enabled ? '启用' : '停用';
    node.querySelector('[data-key="url"]').textContent = source.url;
    node.querySelector('[data-key="count"]').textContent = String(source.lastNodeCount || 0);
    node.querySelector('[data-key="error"]').textContent = source.lastError || '--';

    const toggleBtn = node.querySelector('[data-action="toggle"]');
    toggleBtn.textContent = source.enabled ? '停用' : '启用';
    toggleBtn.addEventListener('click', async () => {
      try {
        await req(`/api/sources/${source.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ enabled: !source.enabled })
        });
        await loadAll();
      } catch (err) {
        toast(err.message);
      }
    });

    const deleteBtn = node.querySelector('[data-action="delete"]');
    deleteBtn.addEventListener('click', async () => {
      if (!window.confirm(`确定删除来源 ${source.name} 吗？`)) return;
      try {
        await req(`/api/sources/${source.id}`, { method: 'DELETE' });
        await loadAll();
      } catch (err) {
        toast(err.message);
      }
    });

    els.sourceTable.appendChild(node);
  }
}

function renderManualNodes(nodes) {
  els.manualNodeTable.innerHTML = '';

  for (const item of nodes) {
    const node = els.nodeRowTpl.content.firstElementChild.cloneNode(true);
    node.querySelector('[data-key="name"]').textContent = item.name;
    node.querySelector('[data-key="enabled"]').textContent = item.enabled ? '启用' : '停用';
    node.querySelector('[data-key="node"]').textContent = item.node;

    const toggleBtn = node.querySelector('[data-action="toggle"]');
    toggleBtn.textContent = item.enabled ? '停用' : '启用';
    toggleBtn.addEventListener('click', async () => {
      try {
        await req(`/api/nodes/${item.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ enabled: !item.enabled })
        });
        await loadAll();
      } catch (err) {
        toast(err.message);
      }
    });

    const deleteBtn = node.querySelector('[data-action="delete"]');
    deleteBtn.addEventListener('click', async () => {
      if (!window.confirm(`确定删除单条节点 ${item.name} 吗？`)) return;
      try {
        await req(`/api/nodes/${item.id}`, { method: 'DELETE' });
        await loadAll();
      } catch (err) {
        toast(err.message);
      }
    });

    els.manualNodeTable.appendChild(node);
  }
}

async function loadStatus() {
  const status = await req('/api/status');
  currentStatus = status;

  els.sourceCount.textContent = String(status.sourceCount || 0);
  els.enabledCount.textContent = String(status.enabledCount || 0);
  els.manualCount.textContent = String(status.manualCount || 0);
  els.nodeCount.textContent = String(status.meta?.lastNodeCount || 0);
  els.lastSuccess.textContent = fmtDate(status.meta?.lastSuccessAt);
  els.subBase64.value = status.subBase64 || '';

  wireImportLinks(status.subBase64 || '');
}

async function loadSources() {
  const data = await req('/api/sources');
  renderSources(data.sources || []);
}

async function loadManualNodes() {
  const data = await req('/api/nodes');
  renderManualNodes(data.nodes || []);
}

async function loadPreview() {
  const data = await req('/api/preview');
  els.preview.textContent = (data.preview || []).join('\n') || '暂无节点';
}

async function loadAll() {
  await Promise.all([loadStatus(), loadSources(), loadManualNodes(), loadPreview()]);
}

els.sourceForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = els.sourceName.value.trim();
  const url = els.sourceUrl.value.trim();
  const enabled = els.sourceEnabled.checked;

  if (!name || !url) {
    toast('请填写名称和 URL');
    return;
  }

  try {
    await req('/api/sources', {
      method: 'POST',
      body: JSON.stringify({ name, url, enabled })
    });

    els.sourceForm.reset();
    els.sourceEnabled.checked = true;
    await loadAll();
  } catch (err) {
    toast(err.message);
  }
});

els.manualNodeForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = els.manualNodeName.value.trim();
  const node = els.manualNodeValue.value.trim();
  const enabled = els.manualNodeEnabled.checked;

  if (!node) {
    toast('请填写单条节点内容');
    return;
  }

  try {
    await req('/api/nodes', {
      method: 'POST',
      body: JSON.stringify({ name, node, enabled })
    });

    els.manualNodeForm.reset();
    els.manualNodeEnabled.checked = true;
    await loadAll();
  } catch (err) {
    toast(err.message);
  }
});

els.refreshBtn.addEventListener('click', async () => {
  try {
    els.refreshBtn.disabled = true;
    els.refreshBtn.textContent = '同步中...';
    await req('/api/refresh', { method: 'POST' });
    await loadAll();
  } catch (err) {
    toast(err.message);
  } finally {
    els.refreshBtn.disabled = false;
    els.refreshBtn.textContent = '立即同步';
  }
});

els.rotateTokenBtn.addEventListener('click', async () => {
  if (!window.confirm('轮换后旧订阅链接会立即失效，确认继续吗？')) return;
  try {
    els.rotateTokenBtn.disabled = true;
    await req('/api/token/rotate', { method: 'POST' });
    await loadStatus();
    toast('订阅 Token 已轮换，旧链接已失效');
  } catch (err) {
    toast(err.message);
  } finally {
    els.rotateTokenBtn.disabled = false;
  }
});

els.logoutBtn.addEventListener('click', async () => {
  try {
    await req('/api/auth/logout', { method: 'POST' });
  } catch {
    // ignore
  } finally {
    location.href = '/login';
  }
});

document.querySelectorAll('[data-copy]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const id = btn.getAttribute('data-copy');
    const input = document.getElementById(id);
    if (!input || !input.value) {
      toast('没有可复制内容');
      return;
    }

    try {
      await navigator.clipboard.writeText(input.value);
      toast('已复制');
    } catch {
      input.select();
      document.execCommand('copy');
      toast('已复制');
    }
  });
});

loadAll().catch((err) => toast(err.message));
setInterval(() => {
  loadStatus().catch(() => {});
}, 10000);
