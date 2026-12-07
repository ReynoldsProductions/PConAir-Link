// Upload queue for the media library: files go up one at a time (the server allows two uploads at once and
// ten a minute), each with its own progress bar. The conform stage is shown by the library grid, which polls.

import { precheckFile, uploadErrorText } from './media-model.js';

// Raw body via XHR: the browser streams the File from disk and reports upload progress.
export function sendFile(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/media?name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('X-C2C-Request', '1');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)); };
    xhr.onerror = () => reject(new Error('upload failed (connection closed - the file may be too large)'));
    xhr.onload = () => {
      let body = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* plain text */ }
      if ((xhr.status === 201 || xhr.status === 202) && body?.data) resolve(body.data);
      else reject(new Error(uploadErrorText(xhr.status, body?.error)));
    };
    xhr.send(file);
  });
}

export function createUploadQueue({ list, onDone }) {
  let chain = Promise.resolve();

  function addRow(file) {
    const li = document.createElement('li');
    li.className = 'up-row';
    const name = document.createElement('span');
    name.className = 'up-name';
    name.textContent = file.name;
    const bar = document.createElement('progress');
    bar.max = 100;
    bar.value = 0;
    const msg = document.createElement('span');
    msg.className = 'up-msg muted small';
    msg.textContent = 'queued';
    li.append(name, bar, msg);
    list.append(li);
    return { li, bar, msg };
  }

  async function run(file, row) {
    const problem = precheckFile(file);
    if (problem) {
      row.msg.textContent = problem;
      row.li.classList.add('up-failed');
      return;
    }
    row.msg.textContent = 'uploading';
    try {
      const entry = await sendFile(file, (pct) => { row.bar.value = pct; });
      row.bar.value = 100;
      row.msg.textContent = entry.state === 'ready' ? 'done' : 'uploaded, converting (see the library below)';
      row.li.classList.add('up-ok');
    } catch (err) {
      row.msg.textContent = err.message;
      row.li.classList.add('up-failed');
    }
    onDone();
  }

  return {
    add(files) {
      for (const file of files) {
        const row = addRow(file);
        chain = chain.then(() => run(file, row));
      }
    },
    clearFinished() {
      list.querySelectorAll('.up-ok, .up-failed').forEach((li) => li.remove());
    },
  };
}
