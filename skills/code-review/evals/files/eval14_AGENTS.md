# Invitation Maker: conventions for agents

## Where new code goes, and naming

- **A screen's logic lives in its view controller or in one `<Screen>Logic.swift`** beside it. A new file is for a
  type two screens share. No one-line helper files.
- Put a new screen in `Controllers/<Feature>/`, named after its class; screen controllers end in `VC`.
