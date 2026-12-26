import { Narrow } from '../components/narrow';
import { DemoEntry } from '../household/demo-entry';
import styles from './about.module.css';
import { ViewHeader } from './view-header';

const FACTS = [
  { term: 'Network', detail: 'Solana devnet' },
  { term: 'Money', detail: 'Test USDC, worth nothing' },
  { term: 'Waits', detail: 'Minutes instead of days' },
  { term: 'Keys', detail: 'Only in this browser' },
] as const;

export function AboutView() {
  return (
    <Narrow>
      <ViewHeader title="About this demo" />
      <div className={styles.about}>
        <dl className={styles.facts}>
          {FACTS.map(({ term, detail }) => (
            <div key={term}>
              <dt>{term}</dt>
              <dd>{detail}</dd>
            </div>
          ))}
        </dl>
        <p>This is not a real way to send money.</p>
        <p>If you clear this browser’s data, the keys and the test money are gone.</p>
        <p>If you play every person yourself, the guardian is not somebody else.</p>
        <p>Anyone can read what happens on this network.</p>
        <div className={styles.entry}>
          <DemoEntry />
        </div>
      </div>
    </Narrow>
  );
}
