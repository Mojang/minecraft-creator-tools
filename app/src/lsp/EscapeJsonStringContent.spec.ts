import { expect } from "chai";
import { escapeJsonStringContent } from "./BedrockLanguageService";

describe("escapeJsonStringContent", () => {
  it("escapes backslashes and quotes in plain and snippet text", () => {
    expect(escapeJsonStringContent('say "a\\b"')).to.equal('say \\"a\\\\b\\"');
    // Snippet \$ and \} stay escapes; a literal backslash or quote becomes a JSON escape the engine keeps.
    expect(escapeJsonStringContent('tag "a\\b" \\$ ${1:x\\}}', true)).to.equal(
      'tag \\\\"a\\\\\\\\b\\\\" \\$ ${1:x\\}}'
    );
  });
});
