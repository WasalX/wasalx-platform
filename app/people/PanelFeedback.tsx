import styles from "./People.module.css";

export function PanelFeedback({ message }: { message: string }) {
  return (
    <div className={`settings-feedback error ${styles.feedback}`} role="alert">
      <span aria-hidden="true">!</span>
      <p>{message}</p>
    </div>
  );
}
