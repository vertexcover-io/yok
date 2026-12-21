# Plan: daily reminder screen

## Goal

Add a Reminder screen after onboarding, and a reminder banner on Home.

## Design Frames

Fidelity: exact (AGENTS.md: "The Figma file is authoritative")

| Screen | File | Width | Route | Layout |
|---|---|---|---|---|
| Reminder | design/screens/031.png | 375 | Launch with `-TestScreen Reminder` as a new user. | Header pinned to the top safe area. Title and illustration stack, centred vertically in the space between the header and the Continue button; that space takes the spare height. Continue pinned 16 pt above the bottom safe area, full width less 24 pt each side. |
| Home, reminder banner | design/screens/032.png | 375 | Launch as a user with a reminder set. | Extends HomeVC, which keeps its own method: the banner sits between the header and the grid. |

## Phase 1: Reminder screen and Home banner

- Build `ReminderVC` in `Controllers/Reminder/` from frame 031.
- Add the banner to `HomeVC` from frame 032.
