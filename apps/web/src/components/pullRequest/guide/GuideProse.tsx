import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createContext, useContext } from "react";

import { cn } from "~/lib/utils";

import ChatMarkdown from "../../ChatMarkdown";
import { PullRequestMarkdown } from "../PullRequestMarkdown";

/** `"offline"` renders for a published copy: no environment to fetch media from or open files in. */
export const GuideProseContext = createContext<
  { readonly environmentId: EnvironmentId; readonly cwd: string } | "offline" | null
>(null);

export function GuideProse({
  text,
  plain = false,
  className,
}: {
  text: string;
  plain?: boolean;
  className?: string;
}) {
  const context = useContext(GuideProseContext);
  if (plain || context === null) return text;
  if (context === "offline") {
    return (
      <ChatMarkdown
        text={text}
        cwd={undefined}
        lineBreaks={false}
        className={cn("space-y-0 [&_.chat-markdown]:text-inherit", className)}
      />
    );
  }
  return (
    <PullRequestMarkdown
      text={text}
      cwd={context.cwd}
      environmentId={context.environmentId}
      lineBreaks={false}
      className={cn("space-y-0 [&_.chat-markdown]:text-inherit", className)}
    />
  );
}
