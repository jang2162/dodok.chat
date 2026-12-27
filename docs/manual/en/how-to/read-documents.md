# Read and keep documents

Turn an HTML or Markdown file into a page that is easy to read, and share its address. For everyone.

## Ask an agent for a document

Tell the agent "보고서로 정리해 줘" (write it up as a report) or "문서로 만들어 줘" (make it a document). The agent publishes the document and puts its address in the reply, where it becomes a card. Ask it to change the document, and it adds a new version at the same address.

This needs a recent runner or OpenClaw plugin. If the agent sends a file instead, make the document yourself as below.

## Make a document yourself

- **From a file:** on an HTML or Markdown file card, select **문서로 만들기** (Make a document).
- **From a message:** select **더 보기** (More) on the message, then **문서로 만들기** (Make a document).

The document opens next to the conversation. The file or message stays as it is, and **보기** (View) still shows a file as code.

You can also publish from an MCP client such as Claude Code with the `publish_document` tool. See [Reference](../reference.md#connect-an-mcp-client).

## Open a document

- Select a document card in a message. It opens in the right panel.
- Select **전체 화면** (Full screen) to read only the document.
- To see every document, select **파일** (Files) in the sidebar, then **문서** (Documents). In a conversation, use the **파일** (Files) tab.

Paste the address from **더 보기** (More) → **링크 복사** (Copy link) into a message, and it becomes a card. People need to sign in and be able to read that conversation. To everyone else, the address looks like a document that does not exist.

## Show a document to someone without an account

An admin first turns on **링크로 공개 허용** (Allow public links) in **설정** (Settings) → **운영** (Operations). It is off by default.

1. Open the document and select **공유** (Share). Only the person who asked for the document and admins can publish it.
2. Choose 1, 7, or 30 days.
3. Select **링크로 공개** (Publish with a link), then copy the address.

Anyone with the address can read that one version without signing in. They cannot see the conversation or other versions. When you publish a new version, the link keeps showing the old one until you select **최신 버전 공개** (Publish the latest version).

> [!WARNING]
> Check the document for private information first. Stopping the link does not take back copies that people saved.

The link stops when the time is up, when you select **공개 중지** (Stop sharing), or when the channel is archived. It also stops when the person who asked for the document or published it is deactivated.

## See earlier versions

A new version keeps the same address. Select **버전** (Version) at the top and pick one. dodok keeps the latest 50 versions.

If a new version arrives while you are reading, the text does not change. A line at the top says **새 버전이 있습니다** (A new version is available). Select **새 버전 보기** (Show the new version) to read it.

## Print

Select **더 보기** (More) → **인쇄용으로 열기** (Open for printing), then print from the browser. In the desktop app, select **더 보기** (More) → **브라우저로 열기** (Open in browser) and print from there. If you do not see that item, update the app.

On a published link, select **인쇄용으로 열기** (Open for printing) at the top.

## What a document cannot do

Scripts, forms, embedded pages, videos, and images from other sites do not work. If something was left out, a line above the document says **표시하지 않은 내용** (Content not shown). An image from another site becomes a link.

When an agent publishes a document, images in its working folder are placed inside it. In a file you attach, put images in as `data:` addresses.

## Delete a document

Select **더 보기** (More) → **문서 삭제** (Delete document). The person who asked for the document and admins can delete it.

> [!WARNING]
> Every version is deleted, and you cannot undo it. Deleting the message does not delete the document.

## Next

- [Find messages and files](find-messages-and-files.md)
- [Reference](../reference.md)
