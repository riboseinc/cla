<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref } from "vue";

/**
 * The account seal. The portal signs people in through Ribose ID; the
 * header shows who holds the session and routes to their record. The
 * trigger carries the member's GitHub avatar (the session is bound to
 * the handle) and the menu opens as a signature block: eyebrow, legal
 * name, role, rule — the portal's own vernacular.
 */
type Me = { bound: { github_login: string }; name: string | null; email: string | null; rosterRole?: string | null; rosterName?: string | null };
const me = ref<Me | null>(null);
const open = ref(false);
const root = ref<HTMLElement | null>(null);
const trigger = ref<HTMLButtonElement | null>(null);
const avatarFailed = ref(false);

async function load() {
  try {
    const res = await fetch("/agreements", { headers: { accept: "application/json" } });
    if (res.status === 200) me.value = (await res.json()) as Me;
  } catch {
    // the header never blocks on the session lookup; signed-out is the fallback
  }
}

function toggle() {
  open.value = !open.value;
}
function close(restoreFocus = false) {
  if (!open.value) return;
  open.value = false;
  if (restoreFocus) trigger.value?.focus();
}
function onKeydown(e: KeyboardEvent) {
  if (e.key === "Escape") close(true);
}
function onPointer(e: PointerEvent) {
  if (!open.value) return;
  if (root.value && !root.value.contains(e.target as Node)) close();
}

onMounted(() => {
  void load();
  document.addEventListener("keydown", onKeydown);
  document.addEventListener("pointerdown", onPointer);
});
onBeforeUnmount(() => {
  document.removeEventListener("keydown", onKeydown);
  document.removeEventListener("pointerdown", onPointer);
});

const login = () => me.value?.bound.github_login ?? "";
const avatarUrl = () => `https://github.com/${login()}.png?size=96`;
const initial = () => (me.value?.rosterName || me.value?.name || login() || "?").trim().charAt(0).toUpperCase();
const displayName = () => me.value?.rosterName?.trim() || me.value?.name?.trim() || `@${login()}`;
const roleLabel = () => (me.value?.rosterRole === "staff" ? "Ribose staff" : me.value?.rosterRole === "contractor" ? "Ribose contractor" : null);
</script>

<template>
  <div v-if="!me" class="flex items-center">
    <a href="/signin/github" class="rounded-sm border border-slate-200 px-3 py-1.5 text-sm font-medium text-slate-600 no-underline transition hover:border-slate-300 hover:text-ink dark:border-slate-800 dark:text-slate-400 dark:hover:border-slate-700 dark:hover:text-white motion-reduce:transition-none">
      Sign in
    </a>
  </div>

  <div v-else ref="root" class="relative">
    <button
      ref="trigger"
      type="button"
      class="flex items-center gap-2 rounded-sm border border-slate-200 py-1 pl-1 pr-2.5 text-slate-700 transition hover:border-slate-300 hover:text-ink dark:border-slate-800 dark:text-slate-300 dark:hover:border-slate-700 dark:hover:text-white motion-reduce:transition-none"
      :aria-expanded="open"
      aria-haspopup="menu"
      :aria-label="`Account menu — ${displayName()}`"
      @click="toggle"
    >
      <img v-if="!avatarFailed" :src="avatarUrl" alt="" width="28" height="28" class="h-7 w-7 rounded-full object-cover" referrerpolicy="no-referrer" @error="avatarFailed = true" />
      <span v-else class="seal" aria-hidden="true">{{ initial() }}</span>
      <span class="hidden font-mono text-xs sm:inline">{{ login() }}</span>
      <svg viewBox="0 0 16 16" class="h-3 w-3 fill-current opacity-60" aria-hidden="true"><path d="M8 11 3 6h10z"/></svg>
    </button>

    <div
      v-if="open"
      role="menu"
      class="absolute right-0 z-50 mt-2 w-64 rounded-sm border border-line bg-white text-paper-ink shadow-lg dark:border-slate-800 dark:bg-ink-2 dark:text-slate-200"
    >
      <div class="flex items-start gap-3 border-b border-line px-4 py-3 dark:border-slate-800">
        <img v-if="!avatarFailed" :src="avatarUrl" alt="" width="40" height="40" class="h-10 w-10 shrink-0 rounded-full object-cover" referrerpolicy="no-referrer" @error="avatarFailed = true" />
        <span v-else class="seal seal-lg" aria-hidden="true">{{ initial() }}</span>
        <div class="min-w-0">
          <p class="eyebrow">Signed in as</p>
          <p class="mt-1 font-serif text-base leading-tight text-ink dark:text-white">{{ displayName() }}</p>
          <p class="mt-0.5 truncate font-mono text-xs text-slate-500 dark:text-slate-400">@{{ login() }}<template v-if="me.email"> · {{ me.email }}</template></p>
          <p v-if="roleLabel()" class="mt-1.5 inline-block rounded-sm bg-brand-50 px-2 py-0.5 font-mono text-[11px] uppercase tracking-[0.14em] text-brand-700 dark:bg-brand-900/40 dark:text-brand-300">{{ roleLabel() }}</p>
        </div>
      </div>
      <nav class="py-1" aria-label="Account">
        <a role="menuitem" href="/agreements" class="block px-4 py-2 text-sm text-slate-700 no-underline hover:bg-slate-50 hover:text-ink dark:text-slate-300 dark:hover:bg-white/5 dark:hover:text-white">My agreements</a>
        <a role="menuitem" href="/agreements#commit-emails" class="block px-4 py-2 text-sm text-slate-700 no-underline hover:bg-slate-50 hover:text-ink dark:text-slate-300 dark:hover:bg-white/5 dark:hover:text-white">Commit emails</a>
        <a role="menuitem" href="/icla" class="block px-4 py-2 text-sm text-slate-700 no-underline hover:bg-slate-50 hover:text-ink dark:text-slate-300 dark:hover:bg-white/5 dark:hover:text-white">Sign the ICLA</a>
        <a role="menuitem" href="/logout" class="block border-t border-line px-4 py-2 text-sm text-slate-500 no-underline hover:bg-slate-50 hover:text-ink dark:border-slate-800 dark:text-slate-400 dark:hover:bg-white/5 dark:hover:text-white">Sign out</a>
      </nav>
    </div>
  </div>
</template>

<style scoped>
/* The stamp initial: the avatar's fallback — a serif letter on an ink
   disc, the portal's signature vernacular in miniature. */
.seal {
  display: grid;
  place-items: center;
  width: 1.75rem;
  height: 1.75rem;
  border-radius: 9999px;
  background: var(--color-ink);
  color: var(--color-paper);
  font-family: Georgia, "Times New Roman", serif;
  font-size: 0.85rem;
  line-height: 1;
}
.seal-lg {
  width: 2.5rem;
  height: 2.5rem;
  font-size: 1.1rem;
}
.dark .seal {
  background: var(--color-paper);
  color: var(--color-ink);
}
button:focus-visible {
  outline: 2px solid var(--color-brand-500);
  outline-offset: 2px;
}
</style>
