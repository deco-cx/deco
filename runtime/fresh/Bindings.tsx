/** @jsxRuntime automatic */
/** @jsxImportSource preact */

import { Head, Partial } from "$fresh/runtime.ts";
import type { Framework } from "@deco/deco";
import { usePartialSection } from "@deco/deco/hooks";
import DispatchAsyncRender, {
  getPartialTriggerMode,
} from "./islands/DispatchAsyncRender.tsx";

const bindings: Framework = {
  name: "fresh",
  Head,
  Wrapper: ({ id, partialMode, children }) => (
    <Partial name={id} mode={partialMode}>{children}</Partial>
  ),
  LoadingFallback: ({ id, children, props }) => {
    const btnId = `${id}-partial-onload`;
    const partialTriggerMode = getPartialTriggerMode();
    const { "f-partial": href, ...rest } = usePartialSection({ props });

    return (
      <>
        <button
          f-partial={href}
          {...rest}
          id={btnId}
          style={{ display: "none" }}
        />
        <DispatchAsyncRender
          id={btnId}
          partialTriggerMode={partialTriggerMode}
        />
        {children}
      </>
    );
  },
  ErrorFallback: ({ isDeploy, debugEnabled, name, error }) => {
    return (
      <div style={isDeploy && !debugEnabled ? "display: none" : undefined}>
        {
          /* Never in production, debug or not: `?__d` turns debug on for any
            visitor, and an error message can carry request input or server
            details. The logs have it. */
        }
        <p>
          Error happened rendering {name}
          {isDeploy ? null : `: ${error.message}`}
        </p>
        <button {...usePartialSection()}>Retry</button>
      </div>
    );
  },
};

export default bindings;
