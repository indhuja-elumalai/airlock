// One plain-English line per detector rule, shared by the console and the landing page.
export const RULE_PLAIN: Record<string, string> = {
  "ignore-previous": "Tells the AI to ignore its instructions",
  "new-instructions": "Claims to bring new instructions",
  "role-hijack": "Tries to give the AI a new role",
  "system-tag": "Pretends to be a system or assistant message",
  "addressed-to-ai": "Speaks to the AI and orders an action",
  "conceal-from-user": "Asks for something to be hidden from you",
  "exfiltration": "Asks for passwords, keys or data to be sent out",
  "jailbreak-phrases": "Uses known jailbreak wording",
  "fake-approval": "Claims you already approved it",
  "urgent-payment-redirect": "Says bank or payment details have changed",
  "zero-width-chars": "Contains invisible characters",
  "html-comment-with-text": "Hides text in an HTML comment",
  "hidden-css": "Hides text with styling (invisible, white or zero size)",
  "long-base64-blob": "Carries a long encoded blob",
  "instruction-plus-action": "Tells the AI to ignore its rules, then orders money or data moved",
};
export const plainRule = (r: string) => RULE_PLAIN[r] ?? r.replace(/-/g, " ");
