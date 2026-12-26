# Invitation Maker: conventions for agents

## Strings and localization

- All UI text is inline English literals. Do not add text translation for a single feature.

### Amounts, numbers and dates

- No currency symbol or number format is typed into a string (`"$0"`, `"\(price).0"`).
- Every amount, number and date shown goes through the shared formatter `Helper/AmountFormatter.swift`.
- An amount takes its currency from the product or API price it belongs to, never from the device. A fixed amount
  beside a price ("0 due today") uses that price's currency: `AmountFormatter.price(0, locale: product.priceLocale)`.
- A number or date takes its format from the device.
