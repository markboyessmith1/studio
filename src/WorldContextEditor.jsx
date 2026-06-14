import React from "react";
import {
  MDXEditor,
  headingsPlugin,
  listsPlugin,
  quotePlugin,
  thematicBreakPlugin,
  linkPlugin,
  linkDialogPlugin,
  markdownShortcutPlugin,
} from "@mdxeditor/editor";
import "@mdxeditor/editor/style.css";

// Full-page rich editor for the show's World context. No toolbar — formatting
// is via markdown shortcuts only. The MDXEditor is uncontrolled (it reads
// `markdown` once on mount), so callers must avoid remounting it on every
// keystroke and only mount it after the saved state has loaded (see the World
// section's stateLoading gate).
export default function WorldContextEditor({ markdown, onChange, className = "" }) {
  return (
    <div className={"world-context-editor bg-white " + className}>
      <MDXEditor
        markdown={markdown || ""}
        onChange={onChange}
        contentEditableClassName="world-context-prose"
        plugins={[
          headingsPlugin(),
          listsPlugin(),
          quotePlugin(),
          thematicBreakPlugin(),
          linkPlugin(),
          linkDialogPlugin(),
          markdownShortcutPlugin(),
        ]}
      />
    </div>
  );
}
