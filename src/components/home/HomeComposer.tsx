"use client";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { armChatEntryReveal } from "@/lib/chatEntryFlag";
import { composerAction, MAX_INPUT_CHARS } from "@/lib/chat/messages";
import { useChat } from "@/lib/chat/useChat";
import { useWorkspace } from "@/lib/useDesktopWorkspace";
import { sendChatFromHome, useChatEngine } from "../chat/v2/chatV2";
import { Icon } from "../ui/Icon";
import composer from "../chat/Composer.module.css";
import styles from "./HomeComposer.module.css";

/**
 * Home's entry to the Sparko chat: the Chat composer's field (same pill, type, icons and placeholder) on one
 * line. Enter / Send starts a NEW conversation with the question (see sendFromHome; earlier chats stay in History)
 * and then opens the Chat tab, where the answer appears. Home itself never shows a conversation.
 */
export function HomeComposer() {
  const router = useRouter();
  const { hydrated } = useChat();
  // S8 desktop workspace: Domov stays mounted next to the chat, so this composer is used again after a send.
  const { active: inWorkspace, revealChat } = useWorkspace();
  // Server-decided engine (GET /api/chat/v2, see ../chat/v2/chatV2.ts); mounting starts the probe early.
  const engine = useChatEngine();
  const [value, setValue] = useState("");
  // Guards the hand-off against a double Enter / tap before the route changes (one submit = one conversation).
  const sending = useRef(false);
  const action = composerAction(value);
  const canSend = action === "send" && hydrated;

  useEffect(() => {
    router.prefetch("/");
  }, [router]);

  const submit = () => {
    if (!canSend || sending.current) return;
    sending.current = true;
    if (!sendChatFromHome(value)) {
      sending.current = false;
      return;
    }
    setValue("");
    if (inWorkspace) {
      // The chat is already on screen (centre column): no entry transition; the cleared field blocks a double send.
      sending.current = false;
      revealChat(); // a collapsed Pogovor column opens next to Domov
      router.push("/");
      return;
    }
    armChatEntryReveal();
    router.push("/");
  };

  return (
    <form
      className={styles.form}
      data-home-composer
      data-chat-engine={engine}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className={`${composer.field} ${styles.field}`}>
        <label htmlFor="home-chat-input" className="sr-only">
          {inWorkspace ? "Novo vprašanje za Sparka (odgovor v pogovoru)" : "Vprašaj Sparka"}
        </label>
        <input
          id="home-chat-input"
          className={`${composer.input} ${styles.input}`}
          type="text"
          // In the workspace the chat's own composer is in the centre column: a distinct hint (and accessible name) keeps the two apart.
          placeholder={inWorkspace ? "Novo vprašanje za Sparka …" : "Vprašaj Sparka o katalogu …"}
          value={value}
          maxLength={MAX_INPUT_CHARS}
          enterKeyHint="send"
          autoComplete="off"
          // Until the store is loaded nothing can be sent, so nothing can be typed (and lost to a native submit) either.
          readOnly={!hydrated}
          onChange={(e) => setValue(e.target.value.slice(0, MAX_INPUT_CHARS))}
        />
        <button
          type={action === "send" ? "submit" : "button"}
          className={action === "send" ? composer.send : composer.mic}
          data-action={action}
          disabled={action === "send" ? !canSend : undefined}
          aria-disabled={action === "mic" ? "true" : undefined}
          aria-label={action === "mic" ? "Glasovni vnos bo na voljo kmalu" : "Pošlji"}
          title={action === "mic" ? "Glasovni vnos bo na voljo kmalu" : undefined}
          onClick={action === "mic" ? (e) => e.preventDefault() : undefined}
        >
          {action === "mic" ? <Icon name="mic" size={20} /> : <Icon name="send" size={20} strokeWidth={2.4} />}
        </button>
      </div>
    </form>
  );
}
