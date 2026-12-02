const TOKEN_KEY = 'software_hub_token';
const RAW_API_URL = (import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '');

export function getApiUrl(path) {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${RAW_API_URL}/api${normalizedPath}`;
}

export function getStoredToken() {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setStoredToken(token) {
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    // Ignore storage quota errors
  }
}

export async function apiRequest(path, options = {}) {
  const token = getStoredToken();
  const headers = new Headers(options.headers || {});
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(getApiUrl(path), {
    ...options,
    headers,
    credentials: 'include',
  });

  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await response.json() : null;

  if (!response.ok) {
    const err = new Error(data?.error || `Request failed (${response.status})`);
    err.status = response.status;
    err.data = data;
    throw err;
  }

  return data;
}

/**
 * Multipart XHR upload with real-time upload progress callback.
 */
export function uploadWithProgress(path, method, formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, getApiUrl(path), true);
    xhr.withCredentials = true;

    const token = getStoredToken();
    if (token) {
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    }

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && typeof onProgress === 'function') {
        onProgress({
          loaded: event.loaded,
          total: event.total,
          percent: Math.round((event.loaded / event.total) * 100),
        });
      }
    };

    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = null;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        const err = new Error(data?.error || `Upload failed (${xhr.status})`);
        err.status = xhr.status;
        reject(err);
      }
    };

    xhr.onerror = () => reject(new Error('Network error while uploading file.'));
    xhr.onabort = () => reject(new Error('Upload cancelled.'));
    xhr.send(formData);
  });
}

async function computeBrowserSha256(file) {
  if (!file || file.size > 150 * 1024 * 1024 || !window.crypto?.subtle) {
    return '';
  }
  try {
    const buffer = await file.arrayBuffer();
    const digest = await window.crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return '';
  }
}

function putFileWithProgress(uploadUrl, file, contentType, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl, true);
    xhr.setRequestHeader('Content-Type', contentType || 'application/octet-stream');

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && typeof onProgress === 'function') {
        onProgress({
          loaded: event.loaded,
          total: event.total,
          percent: Math.round((event.loaded / event.total) * 100),
        });
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        reject(new Error(`Direct storage upload failed (${xhr.status}). Check R2 bucket CORS settings.`));
      }
    };

    xhr.onerror = () =>
      reject(new Error('Direct storage upload blocked. Verify Cloudflare R2 CORS allows PUT from this origin.'));
    xhr.onabort = () => reject(new Error('Upload cancelled.'));
    xhr.send(file);
  });
}

/**
 * Checks if backend uses presigned R2/S3 uploads; if so, uploads directly to R2/S3 and returns metadata.
 * Returns null when backend uses standard multipart upload.
 */
export async function maybeDirectUpload(file, meta, onProgress) {
  if (!file) return null;
  const contentType = file.type || 'application/octet-stream';
  const presign = await apiRequest('/storage/presign-upload', {
    method: 'POST',
    body: JSON.stringify({
      kind: meta.kind || 'release',
      filename: file.name,
      contentType,
      softwareSlug: meta.softwareSlug || '',
      softwareName: meta.softwareName || '',
      versionNumber: meta.versionNumber || '',
    }),
  });

  if (presign.mode !== 'presigned') {
    return null;
  }

  const [sha256] = await Promise.all([
    meta.kind === 'logo' ? Promise.resolve('') : computeBrowserSha256(file),
    putFileWithProgress(presign.uploadUrl, file, presign.contentType || contentType, onProgress),
  ]);

  return {
    storageKey: presign.storageKey,
    storageProvider: presign.storageProvider || 's3',
    originalName: file.name,
    mimeType: contentType,
    sizeBytes: file.size,
    sha256,
  };
}
