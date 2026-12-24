import { Field as UiField, type FieldProps } from "@develma/ui";
import { useEffect } from "react";
import { announce, ensureAnnouncer } from "./announce";

/** ui 의 `Field` 에 오류가 생기거나 바뀔 때 화면 읽기에 알리는 일을 더한 것(`announce`) */
export function Field(props: FieldProps) {
  const { isInvalid, errorMessage } = props;
  const error = isInvalid && typeof errorMessage === "string" ? errorMessage : undefined;
  useEffect(() => void ensureAnnouncer(), []);
  useEffect(() => {
    if (error !== undefined) announce(error);
  }, [error]);
  return <UiField {...props} />;
}
