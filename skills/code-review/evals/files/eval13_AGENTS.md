# Logo Maker: conventions for agents

## Fonts

- **Use Inter through `UIFont(name: "Inter-<Weight>", size: <factor> * viewWidth)`** (`Extension/Fonts.swift:18`).
- **A font's factor is its Figma size divided by the frame's width `W`** (16 / 375 = `0.04266666667`). Write it with
  10 decimals or rounded to 3 (`0.043`); the app uses both. Common values at `W` = 375: 12→`0.032`,
  14→`0.03733333333`, 16→`0.04266666667`, 18→`0.048`, 24→`0.064`. Code review checks each new factor against the
  frame.
- **Set every label's font in a `setupFont()` method** called from `viewDidLoad`.
