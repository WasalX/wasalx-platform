import type { ContentSection } from "../../lib/public-content/types.ts";
import styles from "./public-pages.module.css";

export function ContentSections({
  sections,
  contents,
}: {
  sections: readonly ContentSection[];
  contents: string;
}) {
  return (
    <>
      <nav className={styles.contents} aria-label={contents}>
        <ul>
          {sections.map(({ id, title }) => (
            <li key={id}>
              <a href={`#${id}`}>{title}</a>
            </li>
          ))}
        </ul>
      </nav>
      {sections.map(({ id, title, body }) => (
        <section
          key={id}
          id={id}
          className={styles.section}
          aria-labelledby={`${id}-title`}
        >
          <h2 id={`${id}-title`}>{title}</h2>
          {body.map((block, index) =>
            typeof block === "string" ? (
              <p key={index}>{block}</p>
            ) : (
              <ul key={index}>
                {block.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            ),
          )}
        </section>
      ))}
    </>
  );
}
