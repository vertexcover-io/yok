<script setup lang="ts">
type Look = "ticket" | "design" | "plan" | "build" | "review" | "qa" | "done";
type Station = { name: string; look: Look; loops?: boolean };
type Line = { job: string; run?: string; stations: Station[] };

const review: Station = { name: "Review", look: "review", loops: true };
const qa: Station = { name: "QA", look: "qa", loops: true };
const pullRequest: Station = { name: "Pull request", look: "done" };

const lines: Line[] = [
  {
    job: "Build a feature",
    run: "task",
    stations: [
      { name: "Ticket", look: "ticket" },
      { name: "Design", look: "design" },
      { name: "Plan", look: "plan" },
      { name: "Build", look: "build" },
      review,
      qa,
      pullRequest,
    ],
  },
  {
    job: "Ship a small change",
    run: "quick",
    stations: [
      { name: "Ticket", look: "ticket" },
      { name: "Build", look: "build" },
      review,
      pullRequest,
    ],
  },
  {
    job: "Clear review comments",
    run: "pr-fix",
    stations: [
      { name: "Triage", look: "ticket" },
      { name: "Design", look: "design" },
      { name: "Plan", look: "plan" },
      { name: "Fix", look: "build" },
      review,
      qa,
      { name: "Reply", look: "done" },
    ],
  },
  {
    job: "Protect what works",
    run: "regression",
    stations: [
      { name: "Flow", look: "ticket" },
      { name: "Scenarios", look: "plan" },
      { name: "Tests", look: "build" },
      review,
      pullRequest,
    ],
  },
  {
    job: "Write an agent skill",
    run: "skill",
    stations: [
      { name: "Idea", look: "ticket" },
      { name: "Write", look: "build" },
      { name: "Audit", look: "review", loops: true },
      { name: "Skill", look: "done" },
    ],
  },
  {
    job: "Your own line",
    stations: [
      { name: "Your trigger", look: "ticket" },
      { name: "Your stage", look: "ticket" },
      { name: "Your stage", look: "ticket" },
      { name: "Your check", look: "ticket" },
      { name: "Your result", look: "ticket" },
    ],
  },
];
</script>

<template>
  <ul class="floor">
    <li v-for="line in lines" :key="line.job" class="line">
      <div class="job">
        <strong>{{ line.job }}</strong>
        <code v-if="line.run">yok run {{ line.run }}</code>
        <span v-else>Bug hunts, library upgrades, refactors</span>
      </div>
      <ol class="belt">
        <li v-for="(station, index) in line.stations" :key="index">
          <svg viewBox="0 0 48 48" aria-hidden="true">
            <rect v-if="station.look === 'ticket'" x="7" y="7" width="34" height="34" stroke-dasharray="4 4.5" />
            <template v-else-if="station.look === 'design'">
              <rect x="7" y="7" width="34" height="34" />
              <path d="M7 41 41 7M13 41v-4M20 41v-4M27 41v-4M34 41v-4" />
            </template>
            <path v-else-if="station.look === 'plan'" d="M7 7h34v34H7zM24 7v34M7 24h34" />
            <template v-else-if="station.look === 'build'">
              <path d="M7 7h34v34H7z" />
              <path class="fill" d="M7 25h16v16H7zM25 25h16v16H25zM7 7h16v16H7z" />
            </template>
            <template v-else-if="station.look === 'review'">
              <path class="fill" d="M7 25h16v16H7zM25 25h16v16H25zM7 7h16v16H7zM25 7h16v16H25z" />
              <circle class="scan" cx="29" cy="28" r="9" />
              <path class="scan" d="m35.500 34.500 8 8" />
            </template>
            <template v-else-if="station.look === 'qa'">
              <rect class="fill" x="7" y="7" width="34" height="34" />
              <path class="cut" d="m19 16 14 8-14 8z" />
            </template>
            <template v-else>
              <rect class="done" x="7" y="7" width="34" height="34" />
              <path class="tick" d="m16 25 6 6 11-13" />
            </template>
          </svg>
          <span>{{ station.name }}<template v-if="station.loops">&nbsp;<i title="Loops until it passes, up to a limit">↺</i></template></span>
        </li>
      </ol>
    </li>
  </ul>
  <p class="legend"><i>↺</i> Failed work goes back to be fixed and checked again, up to a set number of times.</p>
</template>

<style scoped>
.floor,
.belt {
  list-style: none;
  margin: 0;
  padding: 0;
}

.line {
  align-items: center;
  border-top: 1px solid var(--vp-c-divider);
  display: grid;
  gap: 16px 32px;
  grid-template-columns: 230px 1fr;
  margin: 0 !important;
  padding: 20px 0;
}

.job {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  font-size: 15px;
  line-height: 1.35;
}

.job strong {
  font-family: var(--yok-font-display);
  font-size: 21px;
  font-weight: 400;
}

.belt {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
}

.belt li {
  font-size: 15px;
  line-height: 1.3;
  margin: 0;
  position: relative;
}

.belt li:not(:last-child)::before {
  animation: belt 1.2s linear infinite;
  background: repeating-linear-gradient(90deg, var(--vp-c-border) 0 8px, transparent 8px 16px);
  content: "";
  height: 2px;
  left: 48px;
  position: absolute;
  right: 4px;
  top: 21px;
}

@keyframes belt {
  to {
    background-position-x: 16px;
  }
}

.belt li > span {
  display: block;
  margin-top: 4px;
}

svg {
  display: block;
  fill: none;
  height: 44px;
  margin-left: -6px;
  stroke: var(--vp-c-text-1);
  stroke-width: 2.4;
  width: 44px;
}

.line:last-child svg {
  stroke: var(--vp-c-brand-1);
}

.fill {
  fill: var(--vp-c-text-1);
  stroke: none;
}

.scan {
  fill: var(--vp-c-bg);
  stroke: var(--vp-c-brand-1);
  stroke-width: 3.4;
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

i {
  color: var(--vp-c-brand-1);
  font-style: normal;
}

.legend {
  border-top: 1px solid var(--vp-c-divider);
  font-size: 15px;
  margin: 0 0 72px;
  padding-top: 16px;
}

@media (max-width: 959px) {
  .line {
    grid-template-columns: 1fr;
  }

  .belt {
    gap: 12px 0;
    grid-template-columns: repeat(4, 1fr);
  }

  .belt li {
    font-size: 14px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .belt li::before {
    animation: none !important;
  }
}
</style>
