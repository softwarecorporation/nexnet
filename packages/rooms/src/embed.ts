import { NexnetChain, RoomSession, type RootSigner } from "./index.js";
import { hex32, roomName } from "@nexnet/chain/protocol";
import { ChainRequestError } from "@nexnet/chain";
import { connectBrowserPasskey, registerBrowserPasskey } from "./passkeys.js";

export interface RoomOptions {
  chain: NexnetChain;
  room: string;
  /** Called only after an explicit Connect wallet click. Host supplies its wallet picker. */
  wallet?: () => Promise<RootSigner>;
  /** Show wallet-approved passkey enrollment, sign-in, and revocation for this origin. */
  passkeys?: boolean;
}

/** Framework-free public room. Mount multiple independent rooms on the same page. */
export function mountNexnetRoom(host: HTMLElement, options: RoomOptions) {
  const room = roomName.parse(options.room);
  const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  if (root.childNodes.length) throw new Error("Unmount the existing room before mounting again");
  root.innerHTML = `<style>
    :host{display:block;min-width:0;color-scheme:dark;font:14px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--nexnet-text,#e9f2f2)}
    *{box-sizing:border-box}
    /* Keep the host page from anchoring to posts. The log still anchors its own scroll position. */
    section{background:var(--nexnet-background,#101820);border:1px solid var(--nexnet-border,#435960);border-radius:8px;overflow:hidden;overflow-anchor:none}
    header,footer,details{padding:16px}header{display:flex;flex-wrap:wrap;align-items:center;gap:12px;border-bottom:1px solid var(--nexnet-border,#435960)}
    h2{font-size:17px;margin:0;flex:1;overflow-wrap:anywhere}p{margin:0}button,input,textarea,select{font:inherit;color:inherit;border:1px solid var(--nexnet-border,#435960);border-radius:4px;background:transparent}
    button{padding:9px 12px;min-height:44px;cursor:pointer}button:hover:enabled{background:var(--nexnet-hover,#253b43)}button:disabled{opacity:.55;cursor:default}
    :focus-visible{outline:2px solid var(--nexnet-focus,#97d4e2);outline-offset:3px;scroll-margin-block:6px}.history:focus-visible{outline-offset:-4px}
    textarea,input,select{padding:10px;min-width:0;width:100%}select option{background:var(--nexnet-background,#101820)}textarea{display:block;resize:vertical;min-height:90px}
    .history{height:320px;overflow:auto;overscroll-behavior-x:contain;padding:16px;scrollbar-gutter:stable}ol{list-style:none;padding:0;margin:0}li+li{margin-top:18px}
    .author{color:var(--nexnet-focus,#97d4e2);overflow-wrap:anywhere}time{color:var(--nexnet-muted,#a5bac0);font-size:12px;margin-left:12px}li p{white-space:pre-wrap;overflow-wrap:anywhere}
    .muted,.notice{color:var(--nexnet-muted,#a5bac0);font-size:12px}.notice{margin-top:10px;min-height:19px;scroll-margin-block:6px}.error{color:#ffb9aa}.account{overflow-wrap:anywhere;margin-bottom:12px}
    footer{border-top:1px solid var(--nexnet-border,#435960)}.actions{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:10px}.actions p{flex:1;min-width:130px}
    details{border-top:1px solid var(--nexnet-border,#435960)}summary{cursor:pointer;min-height:28px}label{display:block;margin:10px 0 6px}.name-form{display:flex;gap:8px;flex-wrap:wrap}.name-form input{flex:1;min-width:120px}
    .passkeys summary,.passkeys input,.passkeys select{min-height:44px}
    @media(max-width:400px){header,footer,details,.history{padding:12px}.history{height:280px}h2{font-size:15px}}
  </style>
  <section aria-labelledby="room-title">
    <header><h2 id="room-title"></h2><button type="button" class="connect">Connect wallet</button></header>
    <div class="history" tabindex="0" role="log" aria-live="polite" aria-relevant="additions"><p class="empty muted">Loading verified history…</p><ol></ol></div>
    <footer><p class="account muted">Read freely. Connect your wallet to post.</p>
      <form class="post-form"><label for="post">Message</label><textarea id="post" required aria-errormessage="notice" disabled placeholder="Connect your wallet to write"></textarea>
      <div class="actions"><p class="muted">Posts are public and permanent. No edits or unsend.</p><button class="send" disabled>Post message</button><button type="button" class="retry" id="refresh" aria-labelledby="refresh room-title">Refresh</button></div></form>
      <p id="notice" class="notice" role="status" aria-live="polite" aria-atomic="true"></p>
    </footer>
    <details><summary id="username-summary" aria-labelledby="username-summary room-title">Your username</summary><p class="muted">One per wallet. Available after seven days. Your wallet approves the claim.</p><form class="name-form"><label for="username">Username</label><input id="username" pattern="[a-z0-9_]{2,32}" minlength="2" maxlength="32" required autocomplete="off" disabled><button class="claim" disabled>Claim username</button></form></details>
    <details class="passkeys" hidden><summary>Passkey sign-in</summary>
      <p class="muted">Your wallet owns your identity. An approved passkey can sign you in here for eleven hours; the passkey itself does not expire. No account key is saved in this page.</p>
      <form class="passkey-find"><label for="identity">Username or full Nexnet ID</label><input id="identity" required maxlength="64" autocomplete="off" spellcheck="false"><div class="actions"><button>Find passkeys</button><button type="button" class="passkey-add">Add passkey with wallet</button></div></form>
      <div class="passkey-choice" hidden><label for="passkey">Approved passkey</label><select id="passkey"></select><div class="actions"><button type="button" class="passkey-signin">Sign in with passkey</button><button type="button" class="passkey-revoke">Revoke selected passkey</button></div></div>
      <p class="muted">Revocation permanently removes sign-in permission on this chain. To delete the passkey itself, use your device’s password manager.</p>
    </details>
  </section>`;
  const title = root.querySelector("h2");
  const connect = root.querySelector<HTMLButtonElement>(".connect");
  const history = root.querySelector<HTMLDivElement>(".history");
  const empty = root.querySelector<HTMLParagraphElement>(".empty");
  const list = root.querySelector<HTMLOListElement>("ol");
  const account = root.querySelector<HTMLParagraphElement>(".account");
  const postForm = root.querySelector<HTMLFormElement>(".post-form");
  const input = root.querySelector<HTMLTextAreaElement>("textarea");
  const send = root.querySelector<HTMLButtonElement>(".send");
  const retry = root.querySelector<HTMLButtonElement>(".retry");
  const notice = root.querySelector<HTMLParagraphElement>(".notice");
  const nameForm = root.querySelector<HTMLFormElement>(".name-form");
  const name = root.querySelector<HTMLInputElement>("#username");
  const claim = root.querySelector<HTMLButtonElement>(".claim");
  const passkeys = root.querySelector<HTMLDetailsElement>(".passkeys");
  const findPasskeys = root.querySelector<HTMLFormElement>(".passkey-find");
  const identityInput = root.querySelector<HTMLInputElement>("#identity");
  const passkeyChoice = root.querySelector<HTMLDivElement>(".passkey-choice");
  const passkeySelect = root.querySelector<HTMLSelectElement>("#passkey");
  const addPasskey = root.querySelector<HTMLButtonElement>(".passkey-add");
  const signinPasskey = root.querySelector<HTMLButtonElement>(".passkey-signin");
  const revokePasskey = root.querySelector<HTMLButtonElement>(".passkey-revoke");
  if (
    !title ||
    !connect ||
    !history ||
    !empty ||
    !list ||
    !account ||
    !postForm ||
    !input ||
    !send ||
    !retry ||
    !notice ||
    !nameForm ||
    !name ||
    !claim ||
    !passkeys ||
    !findPasskeys ||
    !identityInput ||
    !passkeyChoice ||
    !passkeySelect ||
    !addPasskey ||
    !signinPasskey ||
    !revokePasskey
  )
    throw new Error("Room template is incomplete");
  title.textContent = `#${room}`;
  history.ariaLabel = `Public posts in #${room}`;
  notice.ariaLabel = `Status for #${room}`;
  let session: RoomSession | null = null;
  let destroyed = false;
  let busy = false;
  let refreshing: Promise<void> | null = null;
  let historyNotice = false;
  let lastPost: string | undefined;
  let passkeyIdentity: string | null = null;
  let confirmingRevocation = false;
  let lifetime = new AbortController();
  passkeys.hidden = !options.passkeys;

  const updateControls = () => {
    if (destroyed) return;
    if (session && !session.connected) {
      session.disconnect();
      session = null;
    }
    const connected = session !== null;
    connect.disabled = busy || (!connected && !options.wallet);
    connect.textContent = connected ? "Disconnect" : "Connect wallet";
    input.disabled = !connected;
    input.readOnly = busy;
    send.disabled = busy || !connected;
    name.disabled = claim.disabled = busy || !session?.canManageIdentity;
    input.placeholder = connected ? "Write to the room" : "Sign in to write";
    identityInput.disabled = passkeySelect.disabled = busy;
    const findButton = findPasskeys.querySelector("button");
    if (findButton) findButton.disabled = busy;
    addPasskey.disabled = busy || !session?.canManageIdentity;
    signinPasskey.disabled = busy || !passkeySelect.value;
    revokePasskey.disabled =
      busy || !session?.canManageIdentity || session.identity !== passkeyIdentity || !passkeySelect.value;
    revokePasskey.textContent = confirmingRevocation ? "Confirm permanent revocation" : "Revoke selected passkey";
    const identity = session ? options.chain.identity(session.identity) : null;
    account.textContent = session
      ? `${identity?.username ? `@${identity.username} · ` : ""}${session.identity}`
      : options.wallet || options.passkeys
        ? options.passkeys
          ? "Read freely. Connect your wallet or sign in with an approved passkey to post."
          : "Read freely. Connect your wallet to post."
        : "Read-only embed. This site has not configured a wallet connector.";
  };

  const announce = (message: string, isError = false) => {
    if (destroyed) return;
    input.ariaInvalid = null;
    notice.classList.toggle("error", isError);
    if (notice.textContent !== message) notice.textContent = message;
  };

  const report = (error: unknown) => {
    const message =
      error instanceof ChainRequestError
        ? ({
            4: "Your account must be seven days old to claim a username.",
            3: "This wallet already owns a username.",
            5: "That username is taken.",
            44: "Posting was refused. Check room permissions or wait a minute before retrying.",
            38: "Your session is no longer authorized. Disconnect and reconnect your wallet.",
          }[error.rule ?? 0] ?? error.message)
        : error instanceof Error
          ? error.message
          : "Could not reach the chain. Try Refresh.";
    announce(message, true);
  };

  const render = () => {
    if (destroyed) return;
    const posts = options.chain.messages(room);
    empty.hidden = posts.length > 0;
    const noPosts = "No posts yet. Start the conversation.";
    if (!posts.length && empty.textContent !== noPosts) empty.textContent = noPosts;
    const latest = posts.at(-1)?.id;
    if (latest !== lastPost) {
      const atBottom = history.scrollHeight - history.scrollTop - history.clientHeight < 40;
      // Posts are immutable. Keep the overlap as the history window advances so
      // the live log announces only new arrivals, not the whole window again.
      const retained = posts.findIndex((post) => post.id === lastPost) + 1;
      while (list.childElementCount > retained) list.firstElementChild?.remove();
      list.append(
        ...posts.slice(retained).map((post) => {
          const item = document.createElement("li");
          const author = document.createElement("span");
          author.className = "author";
          author.textContent = post.username ? `@${post.username}` : `${post.identity.slice(0, 12)}…`;
          author.title = post.identity;
          const time = document.createElement("time");
          time.dateTime = new Date(post.at).toISOString();
          time.textContent = new Date(post.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
          const body = document.createElement("p");
          body.textContent = post.text;
          item.append(author, time, body);
          return item;
        }),
      );
      lastPost = latest;
      if (atBottom) history.scrollTop = history.scrollHeight;
    }
    updateControls();
  };

  const showPasskeys = (identity: string): void => {
    passkeyIdentity = identity;
    identityInput.value = identity;
    confirmingRevocation = false;
    const previous = passkeySelect.value;
    const credentials = options.chain
      .credentials(identity)
      .filter(
        (credential) =>
          credential.kind === "passkey" &&
          credential.origin === location.origin &&
          credential.rpId === location.hostname,
      );
    passkeySelect.replaceChildren(
      ...credentials.map((credential, index) => {
        const option = document.createElement("option");
        option.value = credential.id;
        option.textContent = `Passkey ${index + 1} · ${credential.id.slice(0, 12)}…`;
        return option;
      }),
    );
    if (credentials.some((credential) => credential.id === previous)) passkeySelect.value = previous;
    passkeyChoice.hidden = credentials.length === 0;
  };

  const refresh = (): Promise<void> => {
    if (destroyed) return Promise.resolve();
    if (!refreshing)
      refreshing = options.chain
        .sync()
        .then(() => {
          render();
          if (historyNotice) {
            historyNotice = false;
            announce("History refreshed.");
          }
        })
        .catch((error) => {
          if (destroyed || busy) return;
          historyNotice = true;
          report(error);
        })
        .finally(() => {
          refreshing = null;
        });
    return refreshing;
  };

  const act = async (action: () => Promise<void>) => {
    if (busy || destroyed) return;
    busy = true;
    historyNotice = false;
    announce("");
    updateControls();
    try {
      await action();
      render();
    } catch (error) {
      report(error);
    } finally {
      busy = false;
      updateControls();
    }
  };

  connect.onclick = () =>
    void act(async () => {
      if (session) {
        session.disconnect();
        session = null;
        return;
      }
      if (!options.wallet) return;
      const signal = lifetime.signal;
      const wallet = await options.wallet();
      signal.throwIfAborted();
      const connected = await RoomSession.connect(options.chain, wallet, signal);
      if (destroyed) {
        connected.disconnect();
        return;
      }
      session = connected;
      if (options.passkeys) showPasskeys(session.identity);
    });
  retry.onclick = () => {
    if (!busy) {
      historyNotice = true;
      announce("Refreshing history…");
    }
    void refresh();
  };
  input.oninput = () => {
    if (input.ariaInvalid) announce("");
  };
  postForm.onsubmit = (event) => {
    event.preventDefault();
    if (destroyed || send.disabled) return;
    const text = input.value;
    // maxlength counts UTF-16 units and silently truncates pasted drafts.
    const bytes = new TextEncoder().encode(text).length;
    if (!text.trim() || bytes > 2000) {
      historyNotice = false;
      announce(
        bytes > 2000
          ? `This message uses ${bytes.toLocaleString("en-US")} UTF-8 bytes. The limit is 2,000.`
          : "Write a message before posting.",
        true,
      );
      input.ariaInvalid = "true";
      input.focus();
      notice.scrollIntoView({ block: "nearest", inline: "nearest" });
      return;
    }
    // Move focus before disabling the button, never after a delayed reply.
    if (send.matches(":focus-visible")) input.focus();
    void act(async () => {
      if (!session) return;
      announce("Posting…");
      notice.scrollIntoView({ block: "nearest", inline: "nearest" });
      await session.post(room, text);
      if (destroyed) return;
      input.value = "";
      announce("Posted to the chain.");
    });
  };
  nameForm.onsubmit = (event) => {
    event.preventDefault();
    void act(async () => {
      if (session) {
        await session.claimUsername(name.value);
        notice.textContent = "Username registered.";
      }
    });
  };
  identityInput.oninput = () => {
    passkeyIdentity = null;
    passkeySelect.replaceChildren();
    passkeyChoice.hidden = true;
    confirmingRevocation = false;
    updateControls();
  };
  passkeySelect.onchange = () => {
    confirmingRevocation = false;
    updateControls();
  };
  findPasskeys.onsubmit = (event) => {
    event.preventDefault();
    void act(async () => {
      const value = identityInput.value.trim().replace(/^@/, "");
      const identity = hex32.safeParse(value).success ? value : (await options.chain.lookupUsername(value)).identity;
      if (!identity) throw new Error("That username is not registered on this chain");
      await options.chain.sync();
      if (destroyed) return;
      showPasskeys(identity);
      if (!passkeySelect.value)
        throw new Error("No approved passkeys for this website. Connect your wallet and add one.");
      notice.textContent = "Choose your passkey, then sign in.";
    });
  };
  addPasskey.onclick = () =>
    void act(async () => {
      if (!session) return;
      notice.textContent = "Create a passkey, then approve it in your wallet. Waiting for chain finality…";
      await registerBrowserPasskey(session, lifetime.signal);
      if (destroyed) return;
      showPasskeys(session.identity);
      notice.textContent = "Passkey approved on-chain. Save your Nexnet ID to sign in again.";
    });
  signinPasskey.onclick = () =>
    void act(async () => {
      if (!passkeyIdentity || !passkeySelect.value) return;
      notice.textContent = "Confirm your passkey on your device. Waiting for chain finality…";
      const connected = await connectBrowserPasskey(
        options.chain,
        passkeyIdentity,
        passkeySelect.value,
        lifetime.signal,
      );
      if (destroyed) {
        connected.disconnect();
        return;
      }
      session?.disconnect();
      session = connected;
      notice.textContent = "Signed in with your passkey. Wallet approval is still required for account changes.";
    });
  revokePasskey.onclick = () => {
    if (!confirmingRevocation) {
      confirmingRevocation = true;
      notice.textContent =
        "This permanently revokes the selected passkey and its sessions. Confirm to request wallet approval.";
      updateControls();
      return;
    }
    void act(async () => {
      if (!session?.canManageIdentity || session.identity !== passkeyIdentity) return;
      await session.revokeCredential("passkey", passkeySelect.value);
      if (destroyed) return;
      showPasskeys(session.identity);
      notice.textContent = "Passkey revoked on-chain. You may also remove it from your password manager.";
    });
  };
  // Containment would trap page swipes even when the entire history fits.
  const scrollBoundary = new ResizeObserver(() => {
    history.style.overscrollBehaviorY = history.scrollHeight > history.clientHeight ? "contain" : "auto";
  });
  scrollBoundary.observe(history);
  scrollBoundary.observe(list);
  updateControls();
  void refresh();
  const timer = setInterval(() => {
    if (!busy) void refresh();
  }, 5000);
  return {
    refresh,
    disconnect() {
      if (destroyed) return;
      lifetime.abort();
      lifetime = new AbortController();
      session?.disconnect();
      session = null;
      updateControls();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      lifetime.abort();
      clearInterval(timer);
      scrollBoundary.disconnect();
      session?.disconnect();
      session = null;
      root.replaceChildren();
    },
  };
}
