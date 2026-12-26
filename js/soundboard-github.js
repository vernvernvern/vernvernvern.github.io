// Saves to this site's files on GitHub. "Edit images" and "Add keys" use it.
window.soundboardGithub = (function () {
  const REPO = 'vernvernvern/vernvernvern.github.io';
  const BRANCH = 'master';
  const API = `https://api.github.com/repos/${REPO}`;
  const KEY_STORE = 'sound-editor-github-key'; // the sound editor puts the GitHub key here

  class GithubError extends Error {
    constructor(status) {
      super({
        401: 'GitHub did not accept the key. Connect GitHub again',
        403: 'The GitHub key cannot save. Connect GitHub again with a new key',
        404: 'The GitHub key cannot reach the site files. Connect GitHub again with a new key',
        409: 'The site changed at the same time. Try again',
        422: 'The site changed at the same time. Try again',
      }[status] || `GitHub has a problem (${status}). Try again later`);
      this.status = status;
      this.badKey = [401, 403, 404].includes(status);
    }
  }

  function readKey() {
    try { return localStorage.getItem(KEY_STORE) || ''; } catch { return ''; }
  }

  async function request(path, body, method = body ? 'POST' : 'GET') {
    const response = await fetch(API + path, {
      method,
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${readKey()}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new GithubError(response.status);
    return response.json();
  }

  // A file, or the list of files in a folder. Gives `none` if it is not there.
  function contents(path, head, none) {
    return request(`/contents/${path}?ref=${head}`).catch(error => {
      if (error.status === 404) return none;
      throw error;
    });
  }

  // Puts the data on GitHub and gives its id. A commit then gives it a file name.
  async function upload(blob) {
    const content = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    return (await request('/git/blobs', { content, encoding: 'base64' })).sha;
  }

  async function commitOnce(message, makeChanges) {
    const head = (await request(`/git/ref/heads/${BRANCH}`)).object.sha;
    const files = await makeChanges(head);
    if (!files.length) return;
    const base = (await request(`/git/commits/${head}`)).tree.sha;
    const next = await request('/git/trees', {
      base_tree: base,
      tree: files.map(file => ({ mode: '100644', type: 'blob', ...file })),
    });
    const made = await request('/git/commits', { message, tree: next.sha, parents: [head] });
    await request(`/git/refs/heads/${BRANCH}`, { sha: made.sha }, 'PATCH');
  }

  // Saves all the changes in one commit, so the site is published one time.
  // makeChanges gets the newest commit and gives the changed files: { path, sha } or { path, content }.
  function commit(message, makeChanges) {
    return commitOnce(message, makeChanges).catch(error => {
      if (error.status !== 409 && error.status !== 422) throw error;
      return commitOnce(message, makeChanges); // another save came first, so start again from the new files
    });
  }

  return { GithubError, readKey, contents, upload, commit };
})();
