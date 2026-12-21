# Plan: daily reminder screen

## Goal

Add a Reminder screen after onboarding, and a reminder banner on Home.

## Phase 1: Reminder screen and Home banner

- Build `ReminderVC` in `Controllers/Reminder/` from frame 031.
- Add the banner to `HomeVC` from frame 032.

## Screen Reuse

2 screens: 0 reuse · 1 extend · 1 new.

### Home, reminder banner: extend `HomeVC` *(agent)*

Extend: Home already has the header and the grid; the banner is one more view between them.

- Add: the reminder banner between the header and the grid.

### Reminder: new `ReminderVC` *(agent)*

New: no existing screen shows a reminder prompt.

## Design Frames

Fidelity: exact (AGENTS.md: "The Figma file is authoritative")

| Screen | File | Width | Layout | Route |
|---|---|---|---|---|
| Reminder | design/screens/031.png | 375 | Header pinned to the top safe area. Title and illustration stack, centred vertically in the space between the header and the Continue button; that space takes the spare height. Continue pinned 16 pt above the bottom safe area, full width less 24 pt each side. | Launch with `-TestScreen Reminder` as a new user. |
| Home, reminder banner | design/screens/032.png | 375 | Header pinned to the top safe area; the banner stacked under it; the grid under the banner takes the spare height. | Launch as a user with a reminder set. |
