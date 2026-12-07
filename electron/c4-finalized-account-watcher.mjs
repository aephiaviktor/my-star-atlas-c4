const CAPTURE_INTERVAL_MS = 30_000;

export function createFinalizedAccountWatcher({
  rpc, url, program, filtersFor, observe, description, connect = endpoint => new WebSocket(endpoint),
}) {
  let profile, socket, retry, handshake;
  let status = 'inactive';
  let disposed = false;
  const captures = new Map();

  function disconnect() {
    clearTimeout(retry);
    clearTimeout(handshake);
    const previous = socket;
    socket = null;
    previous?.close();
  }

  function reconnect() {
    disconnect();
    status = 'reconnecting';
    retry = setTimeout(open, 15_000);
    retry.unref();
  }

  function save(value, context, owner) {
    if (disposed) return;
    try {
      observe(value, context?.slot, owner);
    } catch (error) {
      console.warn(`Unable to read ${description}:`, error.message);
    }
  }

  function capture(owner, { force = false } = {}) {
    if (disposed || !owner) return Promise.resolve();
    const previous = captures.get(owner);
    if (previous?.pending || (!force && previous && Date.now() - previous.startedAt < CAPTURE_INTERVAL_MS)) {
      return previous.task;
    }
    const current = { startedAt: Date.now(), pending: true };
    current.task = rpc.call('getProgramAccounts', [program, {
      commitment: 'finalized', encoding: 'base64', withContext: true, filters: filtersFor(owner),
    }]).then(result => {
      for (const value of result.value) save(value, result.context, owner);
    }).catch(error => {
      console.warn(`Unable to capture ${description}:`, error.message);
    }).finally(() => { current.pending = false; });
    captures.set(owner, current);
    return current.task;
  }

  function open() {
    status = 'connecting';
    const owner = profile;
    const filters = filtersFor(owner);
    void capture(owner);
    let active;
    try { active = socket = connect(url); }
    catch { reconnect(); return; }
    let subscription;
    handshake = setTimeout(() => { if (socket === active) reconnect(); }, 15_000);
    handshake.unref();
    active.addEventListener('open', () => {
      if (socket !== active) return;
      active.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'programSubscribe',
        params: [program, { commitment: 'finalized', encoding: 'base64', filters }] }));
    });
    active.addEventListener('message', event => {
      if (socket !== active) return;
      try {
        const message = JSON.parse(event.data);
        if (message.id === 1) {
          if (!Number.isSafeInteger(message.result)) { reconnect(); return; }
          subscription = message.result;
          clearTimeout(handshake);
          status = 'watching';
          // Cover activity during the gap between the initial read and subscription.
          void capture(owner, { force: true });
          return;
        }
        if (message.method !== 'programNotification' || subscription == null || message.params?.subscription !== subscription) return;
        const { value, context } = message.params.result;
        save(value, context, owner);
      } catch (error) {
        console.warn(`Unable to read ${description} notification:`, error.message);
      }
    });
    const onDisconnect = () => { if (socket === active) reconnect(); };
    active.addEventListener('error', onDisconnect);
    active.addEventListener('close', onDisconnect);
  }

  return {
    capture,
    watch(owner) {
      if (owner === profile) return;
      disconnect();
      profile = owner;
      if (owner) open();
      else status = 'inactive';
    },
    status: () => status,
    dispose() { disposed = true; this.watch(null); },
  };
}
