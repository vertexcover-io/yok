<script setup lang="ts">
const stations = [
  { id: "ticket", name: "Ticket", does: "A prompt, or a Linear or Asana link" },
  { id: "design", name: "Design", does: "One page, approved by you" },
  { id: "plan", name: "Plan", does: "Phases, each with its tests" },
  { id: "build", name: "Build", does: "Written test-first" },
  { id: "review", name: "Review", does: "Five reviewers", rework: "up to 2 passes" },
  { id: "qa", name: "QA", does: "Run and filmed", rework: "up to 4 rounds" },
  { id: "pr", name: "Pull request", does: "With the proof attached" },
];
</script>

<template>
  <ol class="line" aria-label="The task workflow, station by station">
    <li v-for="station in stations" :key="station.id">
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <rect v-if="station.id === 'ticket'" x="7" y="7" width="34" height="34" stroke-dasharray="4 4.5" />
        <template v-else-if="station.id === 'design'">
          <rect x="7" y="7" width="34" height="34" />
          <path d="M7 41 41 7M13 41v-4M20 41v-4M27 41v-4M34 41v-4" />
        </template>
        <path v-else-if="station.id === 'plan'" d="M7 7h34v34H7zM24 7v34M7 24h34" />
        <template v-else-if="station.id === 'build'">
          <path d="M7 7h34v34H7z" />
          <path class="fill" d="M7 25h16v16H7zM25 25h16v16H25zM7 7h16v16H7z" />
        </template>
        <template v-else-if="station.id === 'review'">
          <path class="fill" d="M7 25h16v16H7zM25 25h16v16H25zM7 7h16v16H7zM25 7h16v16H25z" />
          <circle class="scan" cx="29" cy="28" r="9" />
          <path class="scan" d="m35.500 34.500 8 8" />
        </template>
        <template v-else-if="station.id === 'qa'">
          <rect class="fill" x="7" y="7" width="34" height="34" />
          <path class="cut" d="m19 16 14 8-14 8z" />
        </template>
        <template v-else>
          <rect class="done" x="7" y="7" width="34" height="34" />
          <path class="tick" d="m16 25 6 6 11-13" />
        </template>
      </svg>
      <div class="text">
        <strong>{{ station.name }}</strong>
        <span>{{ station.does }}</span>
        <span v-if="station.rework" class="rework">↺ Fails go back, {{ station.rework }}</span>
      </div>
    </li>
  </ol>
</template>

<style scoped>
.line {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  list-style: none;
  margin: 8px 0 72px;
  max-width: none !important;
  padding: 0;
  position: relative;
}

.line::before {
  animation: belt 1.2s linear infinite;
  background: repeating-linear-gradient(90deg, var(--vp-c-border) 0 14px, transparent 14px 24px);
  content: "";
  height: 3px;
  left: 0;
  position: absolute;
  right: 0;
  top: 80px;
}

@keyframes belt {
  to {
    background-position-x: 24px;
  }
}

li {
  margin: 0 !important;
  padding-right: 16px;
}

svg {
  fill: none;
  height: 72px;
  margin-left: -10px;
  stroke: var(--vp-c-text-1);
  stroke-width: 2;
  width: 72px;
}

.fill {
  fill: var(--vp-c-text-1);
  stroke: none;
}

.scan {
  fill: var(--vp-c-bg);
  stroke: var(--vp-c-brand-1);
  stroke-width: 3;
}

.cut {
  fill: var(--vp-c-bg);
  stroke: none;
}

.done {
  fill: var(--vp-c-brand-1);
  stroke: none;
}

.tick {
  stroke: var(--vp-c-bg);
  stroke-width: 4;
}

.text {
  display: flex;
  flex-direction: column;
  font-size: 15px;
  gap: 4px;
  line-height: 1.35;
  margin-top: 26px;
}

strong {
  font-family: var(--yok-font-display);
  font-size: 20px;
  font-weight: 400 !important;
}

.rework {
  color: var(--vp-c-brand-1);
}

@media (max-width: 959px) {
  .line {
    grid-template-columns: 1fr;
    margin-bottom: 48px;
  }

  .line::before {
    animation-name: belt-down;
    background: repeating-linear-gradient(var(--vp-c-border) 0 14px, transparent 14px 24px);
    bottom: 40px;
    height: auto;
    left: 26px;
    right: auto;
    top: 40px;
    width: 3px;
  }

  @keyframes belt-down {
    to {
      background-position-y: 24px;
    }
  }

  li {
    align-items: center;
    display: flex;
    gap: 16px;
    padding: 12px 0;
    position: relative;
  }

  svg {
    background: var(--vp-c-bg);
    flex: none;
    height: 56px;
    margin-left: 0;
    width: 56px;
  }

  .text {
    margin-top: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .line::before {
    animation: none;
  }
}
</style>
