const API_URL = window.location.origin + '/api';

// Wraps fetch to attach the shared-secret token (if the server has one
// configured) and to prompt for it on a 401 so the UI stays usable when
// SCRATCHPAD_TOKEN is set.
async function apiFetch(url, options = {}) {
  const token = localStorage.getItem('scratchpadToken');
  const headers = { ...(options.headers || {}) };
  if (token) headers['X-Scratchpad-Token'] = token;

  const response = await fetch(url, { ...options, headers });
  if (response.status !== 401) return response;

  const entered = prompt('This server requires a Scratchpad token. Enter it:');
  if (!entered) return response;

  localStorage.setItem('scratchpadToken', entered);
  headers['X-Scratchpad-Token'] = entered;
  return fetch(url, { ...options, headers });
}

// Signature of the last rendered item set, used to skip needless re-renders.
let lastItemsSignature = null;

// True when the user is actively selecting text inside a card. Rebuilding the
// DOM mid-selection would wipe their highlight, so we defer rendering.
function hasActiveSelectionInItems() {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
  const container = document.getElementById('itemsContainer');
  if (!container) return false;
  return container.contains(selection.anchorNode) || container.contains(selection.focusNode);
}

async function loadItems() {
  try {
    const response = await apiFetch(`${API_URL}/items`);
    const items = await response.json();

    // Skip re-rendering when the item set is unchanged. The 2s poll used to
    // rebuild the whole DOM every time, which tore down the cards mid-use:
    // it cleared any active text selection and re-triggered the hover
    // transform, making the card "jump" and dropping the highlight (NEW-360).
    const signature = items.map(item => item.id).join(',');
    if (signature === lastItemsSignature) return;

    // Even on a real change, don't rebuild while the user is selecting text —
    // defer to the next poll so their highlight survives long enough to copy.
    if (hasActiveSelectionInItems()) return;

    lastItemsSignature = signature;
    renderItems(items);
  } catch (error) {
    console.error('Error loading items:', error);
  }
}

function renderItems(items) {
  const container = document.getElementById('itemsContainer');

  if (items.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">📭</div>
        <h2>No items yet</h2>
        <p>Start by adding text or uploading an image</p>
      </div>
    `;
    return;
  }

  // Build DOM safely - never use innerHTML with user data
  container.innerHTML = '';
  items.forEach(item => {
    const card = document.createElement('div');
    card.className = 'item-card';

    const header = document.createElement('div');
    header.className = 'item-header';

    const typeLabel = document.createElement('span');
    typeLabel.className = 'item-type ' + (item.type === 'image' ? 'image' : 'text');
    typeLabel.textContent = item.type === 'image' ? '🖼️ Image' : '📝 Text';

    const timeLabel = document.createElement('span');
    timeLabel.className = 'item-time';
    timeLabel.textContent = new Date(item.createdAt).toLocaleTimeString();

    header.appendChild(typeLabel);
    header.appendChild(timeLabel);

    const content = document.createElement('div');
    content.className = 'item-content';

    if (item.type === 'image') {
      const img = document.createElement('img');
      img.src = item.content;
      img.alt = 'Shared image';
      content.appendChild(img);
    } else {
      const pre = document.createElement('pre');
      pre.textContent = item.content;
      content.appendChild(pre);
    }

    const hostname = document.createElement('div');
    hostname.className = 'hostname';
    hostname.textContent = 'From: ' + item.hostname;

    const footer = document.createElement('div');
    footer.className = 'item-footer';

    const copyBtn = document.createElement('button');
    copyBtn.className = 'btn-small btn-copy';
    copyBtn.textContent = 'Copy';
    copyBtn.onclick = () => copyItem(item.id, item.type);

    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'btn-small btn-delete';
    deleteBtn.textContent = 'Delete';
    deleteBtn.onclick = () => deleteItem(item.id);

    footer.appendChild(copyBtn);
    footer.appendChild(deleteBtn);

    card.appendChild(header);
    card.appendChild(content);
    card.appendChild(hostname);
    card.appendChild(footer);

    container.appendChild(card);
  });
}

async function addText() {
  const text = document.getElementById('textInput').value.trim();

  if (!text) {
    showToast('Please enter some text');
    return;
  }

  try {
    const response = await apiFetch(`${API_URL}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: text, type: 'text' })
    });

    if (response.ok) {
      document.getElementById('textInput').value = '';
      showToast('Text added!');
      loadItems();
    }
  } catch (error) {
    showToast('Error adding text');
    console.error(error);
  }
}

// Read an image File/Blob as a base64 data URI and POST it as an image item.
// Shared by the "Upload Image" file picker and clipboard paste so both paths
// behave identically. Returns true on success.
function uploadImageBlob(blob, successMessage = 'Image added!') {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const response = await apiFetch(`${API_URL}/items`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: e.target.result, type: 'image' })
        });

        if (response.ok) {
          showToast(successMessage);
          loadItems();
          resolve(true);
        } else {
          showToast('Error uploading image');
          resolve(false);
        }
      } catch (error) {
        showToast('Error uploading image');
        console.error(error);
        resolve(false);
      }
    };
    reader.onerror = () => {
      showToast('Error reading image');
      resolve(false);
    };
    reader.readAsDataURL(blob);
  });
}

async function addImage() {
  const input = document.getElementById('imageInput');
  const file = input.files[0];

  if (!file) return;

  await uploadImageBlob(file, 'Image uploaded!');
  input.value = '';
}

// Handle text/image paste directly into the scratchpad. Text paste keeps the
// browser's default behavior (fills the textarea). Image data on the clipboard
// (e.g. a screenshot) is uploaded straight away — no need to save it to a file
// first. Attached at the document level so a paste works whether or not the
// textarea is focused.
async function handlePaste(e) {
  const clipboard = e.clipboardData || window.clipboardData;
  if (!clipboard) return;

  const imageItems = Array.from(clipboard.items || [])
    .filter(item => item.kind === 'file' && item.type.startsWith('image/'));

  if (imageItems.length === 0) return; // plain text: let the default paste happen

  // Only prevent default once we know we're handling image data, so text that
  // rides alongside an image doesn't get swallowed silently.
  e.preventDefault();

  for (const item of imageItems) {
    const blob = item.getAsFile();
    if (blob) await uploadImageBlob(blob, 'Image pasted!');
  }
}

// Copy text to the clipboard, working in BOTH secure and non-secure contexts.
// The async Clipboard API (navigator.clipboard) only exists on HTTPS or
// localhost. This app is commonly opened over a Tailscale IP as plain http,
// where navigator.clipboard is undefined and writeText() throws — the cause of
// the "Error copying" message. Fall back to a hidden-textarea execCommand copy,
// which works in non-secure contexts. Returns true on success.
async function copyTextToClipboard(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      // fall through to the legacy path below
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch (e) {
    console.error(e);
    return false;
  }
}

async function copyItem(itemId, type) {
  try {
    const response = await apiFetch(`${API_URL}/items/${itemId}`);
    const item = await response.json();

    if (type === 'text') {
      const ok = await copyTextToClipboard(item.content);
      showToast(ok ? 'Text copied!' : 'Could not copy — select the text and copy manually');
      return;
    }

    // Images: the async clipboard image write needs a secure context (HTTPS or
    // localhost) and ClipboardItem support. Degrade gracefully otherwise
    // instead of throwing.
    if (navigator.clipboard && window.isSecureContext && window.ClipboardItem) {
      const img = new Image();
      img.src = item.content;
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        canvas.getContext('2d').drawImage(img, 0, 0);
        canvas.toBlob(blob => {
          navigator.clipboard.write([
            new ClipboardItem({ 'image/png': blob })
          ]).then(() => showToast('Image copied!'))
            .catch(() => showToast('Image copy not supported here'));
        });
      };
      img.onerror = () => showToast('Image copy not supported here');
    } else {
      showToast('Image copy needs HTTPS or localhost');
    }
  } catch (error) {
    showToast('Error copying item');
    console.error(error);
  }
}

async function copyLastItem() {
  try {
    const response = await apiFetch(`${API_URL}/items`);
    const items = await response.json();
    if (items.length > 0) {
      await copyItem(items[0].id, items[0].type);
    } else {
      showToast('No items to copy');
    }
  } catch (error) {
    console.error(error);
  }
}

async function deleteItem(itemId) {
  try {
    await apiFetch(`${API_URL}/items/${itemId}`, { method: 'DELETE' });
    showToast('Item deleted');
    loadItems();
  } catch (error) {
    console.error(error);
  }
}

async function clearAll() {
  if (confirm('Are you sure you want to clear all items?')) {
    try {
      await apiFetch(`${API_URL}/clear`, { method: 'POST' });
      showToast('All items cleared');
      loadItems();
    } catch (error) {
      console.error(error);
    }
  }
}

function showToast(message) {
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 3000);
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

document.getElementById('addTextBtn').addEventListener('click', addText);
document.getElementById('uploadImageBtn').addEventListener('click', () => {
  document.getElementById('imageInput').click();
});
document.getElementById('imageInput').addEventListener('change', addImage);
document.getElementById('copyLastBtn').addEventListener('click', copyLastItem);
document.getElementById('clearAllBtn').addEventListener('click', clearAll);

// Paste images (and text) directly into the page — see handlePaste.
document.addEventListener('paste', handlePaste);

// Load items on page load
loadItems();

// Refresh items every 2 seconds
setInterval(loadItems, 2000);

// Allow Enter key to submit text
document.getElementById('textInput').addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    addText();
  }
});
