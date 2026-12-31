import type { SVGProps } from 'react';

/** The rail uses the same 24-unit stroke grid as its Lucide neighbors. */
export function LodyBotOutlineIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      width={24}
      height={24}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M4.6 10C3 7.5 3 5.7 4.5 4.6a10.6 10.6 0 0 1 14.9 14.9C18.3 21 16.5 21 14 19.4" />
      <path d="M4.5 4.6c3.7-2.5 17.4 11.2 14.9 14.9M8 10l-6 6m9.5-3.5-8 8M14 16l-6 6" />
    </svg>
  );
}

export function LodyBotIcon({ size = 16, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="172 183 695 697"
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <path d="M676 801C664 799 657 797 644 792 631 788 609 777 604 774 599 769 597 764 597 756 597 746 602 738 611 734 619 731 624 732 639 739 664 750 679 754 696 754 708 754 715 753 724 748 736 742 744 731 749 715 751 705 751 681 748 666 733 590 691 516 626 450 585 410 544 380 497 357 448 332 395 318 352 318 315 318 293 331 287 356 282 376 287 401 304 437 308 444 310 452 311 454 312 465 305 475 294 479 285 481 278 479 271 473 265 467 250 438 244 419 238 400 237 392 237 372 237 355 237 351 239 343 246 313 262 292 292 267 376 201 478 172 579 187 706 206 809 291 849 411 862 449 867 484 867 526 867 580 858 627 836 679 825 707 805 743 790 762 773 782 750 797 724 801 713 804 688 803 676 801Z" />
      <path
        d="M202.4 691.4 386.8 501.8M254 816 511 548M390.2 849.5 572.8 659.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="60"
        strokeLinecap="round"
      />
    </svg>
  );
}
