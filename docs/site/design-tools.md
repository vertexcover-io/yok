# Design tools

Give yok the design, and it builds to it and checks the result against it.

## Pictures

Attach mockups or screenshots to the ticket. yok downloads them with it. See [Issue trackers](./issue-trackers.md).

## Figma

There are two ways. The export gives the best match, because it carries the exact sizes, colors and text.

### Export the design (best)

yok has its own Figma plugin, *Export designs for yok*. [How to install it](https://github.com/vertexcover-io/yok/blob/main/packages/figma-plugin/README.md).

1. In Figma, select the frames you want built.
2. Run the plugin, press **Export**, then **Save zip**.
3. Attach the zip to the ticket, or name it in the prompt:

```sh
yok run task --prompt "Build the checkout screen from ~/Downloads/checkout.zip"
```

yok turns it into a list of every screen, part and value. The plan, the build and the review all work from that list.

### Link to a frame

Put the link to the frame in the ticket. The agent needs a Figma MCP server to open it; add one with [`mcpServers`](./agent-settings.md#give-the-agent-mcp-servers). It gets a picture of the frame, not the exact values.

If it cannot open a design, it asks whether to go on without it.

## Check the match

In the `task` workflow, yok compares each finished screen with its design, on every device you list, and fixes what differs. See [Proof that it works](./proof.md).
